// The position of the phone or computer: when is it too old, or too rough, to
// be stamped onto a packet? `node --test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PhonePosition, MAX_AGE_S, MAX_AGE_STILL_S, MAX_ERROR_M } from '../phone-position.js';

// A phone or computer whose clock and position the test moves. north: metres.
function world({ native = true } = {}) {
    const w = { t: 1_800_000_000_000, resting: false };
    w.pos = new PhonePosition({ native, resting: () => w.resting, now: () => w.t });
    w.at = (north, { accuracy = 5, ageMs = 0 } = {}) =>
        w.pos.got({ lat: 50 + north / 111320, lon: 14, accuracy }, w.t - ageMs);
    w.wait = s => { w.t += s * 1000; };
    // A position every second, `mps` metres apart.
    w.walk = (seconds, mps) => { for (let i = 0; i < seconds; i++) { w.wait(1); w.at((i + 1) * mps); } };
    return w;
}

test('no position yet', () => {
    for (const native of [true, false]) {
        const { pos } = world({ native });
        assert.equal(pos.isCurrent(), false);
        assert.equal(pos.note().text, '⚠ no position');
    }
});

test('the app: on the move, a position that is no longer updated counts for 30 s', () => {
    const w = world();
    w.walk(60, 1.4);
    assert.equal(w.pos.isCurrent(), true);
    assert.equal(w.pos.note(), null);
    w.wait(MAX_AGE_S);
    assert.equal(w.pos.isCurrent(), true);
    w.wait(1);
    assert.equal(w.pos.isCurrent(), false);
    assert.equal(w.pos.note().text, '⚠ position 31 s old');
    w.wait(300);
    assert.equal(w.pos.note().text, '⚠ position 5 min old');
    w.at(500);
    assert.equal(w.pos.isCurrent(), true, 'the signal is back');
});

test('the app: standing still, it counts for 2 minutes', () => {
    const w = world();
    for (let i = 0; i < 60; i++) { w.wait(1); w.at(i % 2 ? 6 : -6); }   // jitter
    w.wait(MAX_AGE_STILL_S);
    assert.equal(w.pos.isCurrent(), true);
    w.wait(1);
    assert.equal(w.pos.isCurrent(), false);
});

test('jitter as large as the reported error is no movement, a slow walk is', () => {
    const w = world();
    w.at(0, { accuracy: 60 }); w.wait(1); w.at(110, { accuracy: 60 });
    w.wait(MAX_AGE_S + 1);
    assert.equal(w.pos.isCurrent(), true, 'could be the same place');
    const slow = world();
    slow.walk(60, 0.6);
    slow.wait(MAX_AGE_S + 1);
    assert.equal(slow.pos.isCurrent(), false);
});

test('having moved earlier doesn\'t count once we have been standing for 2 minutes', () => {
    const w = world();
    w.walk(60, 10);
    for (let i = 0; i < 121; i++) { w.wait(1); w.at(600); }
    w.wait(MAX_AGE_S + 1);
    assert.equal(w.pos.isCurrent(), true);
});

test('the app: the last known place of an earlier day isn\'t used', () => {
    const w = world();
    w.at(0, { ageMs: 26 * 3600_000 });
    assert.equal(w.pos.isCurrent(), false);
    assert.equal(w.pos.note().text, '⚠ position 26 h old');
});

test('the app: a phone that Android has found lying still is where it was', () => {
    const w = world();
    w.at(0);
    w.resting = true;   // GPS turned off
    w.wait(3 * 3600);
    assert.equal(w.pos.isCurrent(), true);
    w.resting = false;  // picked up, no signal
    assert.equal(w.pos.isCurrent(), false);
    // …but not if we were on the move when the updates stopped
    const m = world();
    m.walk(60, 10);
    m.resting = true;
    m.wait(3 * 3600);
    assert.equal(m.pos.isCurrent(), false);
});

test('a clock set back doesn\'t make a position newer', () => {
    const w = world();
    w.at(0);
    w.wait(-3600);
    assert.equal(w.pos.isCurrent(), false);
    w.at(0);
    assert.equal(w.pos.isCurrent(), true);
});

test('the app: an approximate location is too rough to use', () => {
    const w = world();
    assert.equal(w.pos.tooRough(MAX_ERROR_M), false);
    assert.equal(w.pos.tooRough(2000), true);
    assert.equal(w.pos.isCurrent(), false);
    assert.equal(w.pos.note().text, '⚠ position ±2 km');
    assert.equal(w.pos.tooRough(5), false);   // the precise one was allowed
    w.at(0);
    assert.equal(w.pos.note(), null);
});

test('a browser: silence means that the position hasn\'t changed', () => {
    const w = world({ native: false });
    w.walk(60, 10);
    w.wait(6 * 3600);
    assert.equal(w.pos.isCurrent(), true);
    assert.equal(w.pos.tooRough(20000), false, 'a browser has no better one to offer');
});

test('a browser: hidden while on the move, the position counts for 30 s', () => {
    const w = world({ native: false });
    w.walk(60, 10);
    w.wait(600);
    w.pos.lost();
    w.wait(MAX_AGE_S);
    assert.equal(w.pos.isCurrent(), true, 'counted from when the updates stopped');
    w.pos.lost();       // another reason: the clock runs on
    w.wait(1);
    assert.equal(w.pos.isCurrent(), false);
    assert.equal(w.pos.note().text, '⚠ position 10 min old');
    w.at(9000);         // in front again
    w.wait(3600);
    assert.equal(w.pos.isCurrent(), true);
});

test('a browser: a computer that wasn\'t moved stays where it was', () => {
    const w = world({ native: false });
    w.at(0);
    w.pos.lost();
    w.wait(6 * 3600);
    assert.equal(w.pos.isCurrent(), true);
});
