// Unit tests for ColumnModel (column-model.js) — the stateful half of the
// column system: the lifecycle (resolve/add/rename/split with hook fan-out),
// the session stats (ingest, recompute, disk widening) and the display sort.
// The pure resolution semantics are pinned separately in column-key.test.js.
// `node --test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ColumnModel } from '../column-model.js';

function make() {
    const events = [];
    const m = new ColumnModel({
        displayId: id => id,
        onAdd:    k => events.push(['add', k]),
        onRename: (o, n) => events.push(['rename', o, n]),
        onSplit:  (e, c, p) => events.push(['split', e, c, p]),
    });
    return { m, events };
}

// ---- lifecycle ---------------------------------------------------------------

test('resolve: a new raw id adds its column; a longer id promotes (rename hook)', () => {
    const { m, events } = make();
    assert.equal(m.resolve('12'), '12');
    assert.deepEqual(m.list, ['12']);
    // longer id for the same node → column promoted, hook told to retag views
    assert.equal(m.resolve('1234'), '1234');
    assert.deepEqual(m.list, ['1234']);
    assert.deepEqual(events, [['add', '12'], ['rename', '12', '1234']]);
    // another packet of the same node, or one that may be from it, is no news
    m.resolve('1234'); m.resolve('12');
    assert.equal(events.length, 2);
});

test('resolve: a sibling id splits a column that absorbed short-precision entries', () => {
    const { m, events } = make();
    // '12' packets absorbed into a column later promoted to '1234'
    // (minPrecision 1 records that short evidence lives inside it).
    m.resolve('12');   m.noteObservation('12', '12', 1, 1, -90);
    m.resolve('1234'); m.noteObservation('1234', '1234', 2, 1, -90);
    // A distinct sibling arrives: the short entries inside '1234' are now
    // ambiguous → collision column + onSplit for the view retagging.
    const key = m.resolve('1289');
    assert.equal(key, '1289');
    assert.ok(m.has('1234') && m.has('1289'), 'specific columns exist');
    const split = events.find(e => e[0] === 'split');
    assert.ok(split, 'split hook fired');
    assert.equal(split[1], '1234', 'the absorbing column is split');
    assert.ok(m.has(split[2]), 'the collision column was registered');
    assert.equal(split[3], 2, 'existing precision (bytes) passed for entry filtering');
});

test('rename merges stats into an existing target (totals add, newer lasts win)', () => {
    const { m } = make();
    m.add('AA'); m.add('BB');
    m.noteObservation('AA', 'AA', 100, 5, -80);
    m.noteObservation('BB', 'BB', 200, 1, -100);
    m.rename('AA', 'BB');
    assert.deepEqual(m.list, ['BB'], 'merged, not duplicated');
    const s = m.stats('BB');
    assert.equal(s.count, 2);
    assert.equal(s.lastSeen, 200);
    assert.equal(s.lastSnr, 1, 'newer side wins the last values');
    assert.equal(s.maxSnr, 5, 'maxes merge');
    assert.equal(s.maxRssi, -80);
    assert.equal(m.stats('AA'), undefined);
});

test('remove drops column, stats and colour seed; clear resets everything', () => {
    const { m } = make();
    m.add('AA'); m.noteObservation('AA', 'AA', 1, 1, -90); m.colorSeed('AA');
    m.remove('AA');
    assert.equal(m.count, 0);
    assert.equal(m.stats('AA'), undefined);
    m.add('BB');
    m.clear();
    assert.equal(m.count, 0);
});

// ---- stats -------------------------------------------------------------------

test('the version tells when the list of columns is another one', () => {
    const { m } = make();
    const changes = fn => { const was = m.version; fn(); return m.version !== was; };
    assert.ok(changes(() => m.resolve('12')));
    assert.ok(!changes(() => m.resolve('12')));
    assert.ok(changes(() => m.resolve('12AB')), 'promoted');
    m.noteObservation('12AB', '12', 1, 1, -90);
    assert.ok(changes(() => m.resolve('12CD')), 'split');
    assert.ok(!changes(() => { m.noteObservation('12CD', '12CD', 1, 1, -90); m.sort({ recentCount: new Map(), pageCounts: new Map() }); }));
    assert.ok(!changes(() => m.recomputeFromPoints('12CD', [], true)), 'only its numbers');
    assert.ok(changes(() => m.recomputeFromPoints('12CD', [])), 'no packets left');
    assert.ok(changes(() => m.mergeDiskAggregates(new Map([['12CD', { count: 1, lastSeen: 1, minPrecision: 2 }]]))));
    assert.ok(changes(() => m.rename('12CD', '12AB')), 'merged');
    assert.ok(changes(() => m.remove('12AB')));
    assert.ok(!changes(() => m.remove('12AB')), 'it was not there');
    assert.ok(changes(() => m.clear()));
});

test('noteObservation accumulates like live ingest (nulls keep previous values)', () => {
    const { m } = make();
    m.add('AA');
    m.noteObservation('AA', 'AA', 100, 5, -80);
    m.noteObservation('AA', 'AA', 200, null, null);   // packet without SNR/RSSI
    const s = m.stats('AA');
    assert.equal(s.count, 2);
    assert.equal(s.lastSeen, 200);
    assert.equal(s.lastSnr, 5, 'null does not clobber the last reading');
    assert.equal(s.maxRssi, -80);
});

test('recomputeFromPoints rebuilds stats and removes empty columns', () => {
    const { m } = make();
    m.add('AA'); m.add('GONE');
    m.noteObservation('GONE', 'GONE', 1, 1, -90);
    const pts = [
        { col: 'AA', rawId: 'AA', time: 10, snr: 2, rssi: -70 },
        { col: 'AA', rawId: 'AA', time: 20, snr: 8, rssi: -95 },
    ];
    m.recomputeFromPoints('AA', pts);
    m.recomputeFromPoints('GONE', pts);   // no points left → dissolve
    assert.equal(m.stats('AA').count, 2);
    assert.equal(m.stats('AA').maxSnr, 8);
    assert.equal(m.stats('AA').lastSnr, 8);
    assert.ok(!m.has('GONE'), 'zero-point column removed');
});

test('recomputeFromPoints: a column of which only the disk has packets stays in the list', () => {
    const { m } = make();
    m.add('AA'); m.noteObservation('AA', 'AA', 1, 1, -90);
    m.recomputeFromPoints('AA', [], true);
    assert.ok(m.has('AA'));
    assert.equal(m.stats('AA'), undefined);
});

test('a short id that only the disk still knows is ambiguous once a sibling comes', () => {
    const { m, events } = make();
    m.resolve('1234'); m.noteObservation('1234', '1234', 100, 5, -80);
    m.mergeDiskAggregates(new Map([['1234', { count: 9, lastSeen: 90, maxSnr: 5, maxRssi: -80, lastSnr: 5, lastRssi: -80, minPrecision: 1 }]]));
    m.resolve('1289');
    assert.ok(events.some(e => e[0] === 'split' && e[1] === '1234'), JSON.stringify(events));
});

test('mergeDiskAggregates widens live totals and re-adds disk-only columns', () => {
    const { m } = make();
    m.add('LIVE');
    m.noteObservation('LIVE', 'LIVE', 100, 5, -80);
    const agg = new Map([
        ['LIVE', { count: 50, lastSeen: 90, maxSnr: 9, maxRssi: -60, lastSnr: 1, lastRssi: -99, minPrecision: 2 }],
        ['DISK', { count: 7,  lastSeen: 80, maxSnr: 3, maxRssi: -70, lastSnr: 3, lastRssi: -70, minPrecision: Infinity }],
    ]);
    assert.equal(m.mergeDiskAggregates(agg), true);
    const live = m.stats('LIVE');
    assert.equal(live.count, 50, 'total widened from disk');
    assert.equal(live.maxSnr, 9);
    assert.equal(live.lastSnr, 5, 'exact live last value kept');
    assert.equal(live.lastSeen, 100, 'live lastSeen kept');
    assert.ok(m.has('DISK'), 'disk-only column added');
    assert.ok(Number.isFinite(m.stats('DISK').minPrecision), 'minPrecision backfilled');
    assert.equal(m.mergeDiskAggregates(agg), false, 'idempotent → no change reported');
});

// ---- sort + colours -----------------------------------------------------------

test('sort ladder: recent count, page presence, lastRssi, lastSnr, total, name', () => {
    const { m } = make();
    for (const c of ['NAME_B', 'NAME_A', 'TOTAL', 'SNR', 'RSSI', 'PAGE', 'RECENT']) m.add(c);
    m.noteObservation('TOTAL', 'TOTAL', 1, null, null);
    m.noteObservation('TOTAL', 'TOTAL', 2, null, null);
    m.noteObservation('SNR',  'SNR',  1, 5, null);
    m.noteObservation('RSSI', 'RSSI', 1, 5, -60);
    m.sort({
        recentCount: new Map([['RECENT', 3]]),
        pageCounts:  new Map([['PAGE', 2]]),
    });
    assert.deepEqual(m.list, ['RECENT', 'PAGE', 'RSSI', 'SNR', 'TOTAL', 'NAME_A', 'NAME_B']);
});

test('color(): stable per column, dark variant only lifts lightness', () => {
    const { m } = make();
    const light = m.color('AB12');
    assert.equal(m.color('AB12'), light, 'deterministic');
    assert.match(light, /^hsl\(\d+, \d+%, \d+%\)$/);
    const dark = m.color('AB12', { dark: true });
    assert.notEqual(dark, light);
    const [, hL, sL, lL] = light.match(/hsl\((\d+), (\d+)%, (\d+)%\)/).map(Number);
    const [, hD, sD, lD] = dark.match(/hsl\((\d+), (\d+)%, (\d+)%\)/).map(Number);
    assert.equal(hD, hL, 'hue unchanged in dark variant');
    assert.equal(sD, sL, 'saturation unchanged in dark variant');
    assert.ok(lD > lL && lD <= 90, 'dark variant lifts lightness, capped at 90');
    assert.notEqual(m.color('CD34'), light, 'different columns differ');
});

test('colorSeed is deterministic in the display id and survives re-ask', () => {
    const { m } = make();
    const s1 = m.colorSeed('AB12');
    assert.equal(m.colorSeed('AB12'), s1, 'memoised');
    m.remove('AB12');
    assert.equal(m.colorSeed('AB12'), s1, 'recomputed identically after eviction');
    assert.notEqual(m.colorSeed('CD34'), s1);
});

test('noteObservation: an older observation (CSV import) never rewinds lastSeen / last SNR / last RSSI', () => {
    const { m } = make();
    m.resolve('5E');
    m.noteObservation('5E', '5E', 2_000, 7, -80);        // live, a minute ago
    m.noteObservation('5E', '5E', 1_000, -3, -115);      // imported, yesterday
    const s = m.stats('5E');
    assert.equal(s.lastSeen, 2_000);
    assert.equal(s.lastSnr, 7);
    assert.equal(s.lastRssi, -80);
    assert.equal(s.count, 2, 'still counted');
    assert.equal(s.maxSnr, 7);
    m.noteObservation('5E', '5E', 3_000, null, -70);     // newer, no SNR → keep last non-null SNR
    assert.equal(m.stats('5E').lastSnr, 7);
    assert.equal(m.stats('5E').lastRssi, -70);
});
