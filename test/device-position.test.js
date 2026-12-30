// The position a companion radio reports: how old is its GPS fix (the reply to
// the CLI command "gps", firmware v1.19.0+), and does every packet get a
// current reading — also when the page's timers stand still. Reply texts are
// copied from the format strings in MeshCore's CommonGpsPrefs.cpp.
// `node --test`.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { DevicePosition, parseGpsStatus, isGpsStale, formatGpsAge, gpsNote, gpsReplyText,
         GPS_COMMAND, GPS_MAX_AGE_S } from '../device-position.js';

// --- the reply text -------------------------------------------------------------

test('GPS on with a fix: age and satellites', () => {
    assert.deepEqual(parseGpsStatus('> on, active, 7 sats 3s ago, continuous'), { state: 'on', ageS: 3, sats: 7 });
    assert.deepEqual(parseGpsStatus('> on, active, 12 sats 0s ago, continuous'), { state: 'on', ageS: 0, sats: 12 });
    assert.deepEqual(parseGpsStatus('> on, waiting, 5 sats 4m ago, periodic (300s)'), { state: 'on', ageS: 240, sats: 5 });
    assert.deepEqual(parseGpsStatus('> on, waiting, 6 sats 3h ago, periodic (14400s)'), { state: 'on', ageS: 10800, sats: 6 });
    assert.deepEqual(parseGpsStatus('> on, inactive, 6 sats 59s ago, continuous'), { state: 'on', ageS: 59, sats: 6 });
});

test('GPS on without a fix since power-on', () => {
    assert.deepEqual(parseGpsStatus('> on, active, no fix, continuous'), { state: 'on', ageS: null, sats: 0 });
    assert.deepEqual(parseGpsStatus('> on, waiting, no fix, periodic (60s)'), { state: 'on', ageS: null, sats: 0 });
});

test('GPS off, no GPS, older firmware', () => {
    assert.deepEqual(parseGpsStatus('> off, continuous'), { state: 'off' });
    assert.deepEqual(parseGpsStatus('> off, periodic (300s)'), { state: 'off' });
    assert.deepEqual(parseGpsStatus('Error, gps provider not found'), { state: 'none' });
    assert.deepEqual(parseGpsStatus('Unknown command'), { state: 'unsupported' });
});

test('GPS turned off by a switch on the radio is off, though the setting says on', () => {
    assert.deepEqual(parseGpsStatus('> on, off(hw), 6 sats 3h ago, continuous'), { state: 'off' });
    assert.deepEqual(parseGpsStatus('> on, off(hw), no fix, continuous'), { state: 'off' });
});

test('a reply of an unknown shape is "unknown", and says nothing', () => {
    for (const t of ['', '> on', 'OK', '> on, active, 3D fix', '> maybe', null, undefined]) {
        assert.deepEqual(parseGpsStatus(t), { state: 'unknown' }, JSON.stringify(t));
        assert.equal(isGpsStale(parseGpsStatus(t)), false);
        assert.equal(gpsNote(parseGpsStatus(t)), null);
    }
});

test('surrounding whitespace and line ends are tolerated', () => {
    assert.deepEqual(parseGpsStatus('  > on, active, 7 sats 3s ago, continuous\r\n'), { state: 'on', ageS: 3, sats: 7 });
});

test('our own question is told apart by its tag', () => {
    // The firmware takes "xx|" off a command longer than 4 characters and puts
    // it in front of the reply, "Unknown command" included.
    assert.match(GPS_COMMAND, /^..\|gps$/);
    const tag = GPS_COMMAND.slice(0, 3);
    assert.equal(gpsReplyText(tag + '> off, continuous'), '> off, continuous');
    assert.equal(gpsReplyText(tag + 'Unknown command'), 'Unknown command');
    // The same command typed into the console, and replies to others.
    for (const t of ['> off, continuous', 'Unknown command', '> on', 'OK', ''])
        assert.equal(gpsReplyText(t), null, t);
});

// --- what the app makes of it ---------------------------------------------------

test('a position is stale only with GPS on and an old or missing fix', () => {
    const on = ageS => ({ state: 'on', ageS, sats: 7 });
    assert.equal(isGpsStale(on(0)), false);
    assert.equal(isGpsStale(on(GPS_MAX_AGE_S)), false);
    assert.equal(isGpsStale(on(GPS_MAX_AGE_S + 1)), true);
    assert.equal(isGpsStale(on(null)), true);
    // A fixed position, and firmware that can't tell.
    for (const state of ['off', 'none', 'unsupported', 'unknown']) assert.equal(isGpsStale({ state }), false, state);
    assert.equal(isGpsStale(null), false);
    assert.equal(isGpsStale(undefined), false);
});

test('age wording', () => {
    assert.equal(formatGpsAge(45), '45 s');
    assert.equal(formatGpsAge(60), '1 min');
    assert.equal(formatGpsAge(720), '12 min');
    assert.equal(formatGpsAge(3600), '1 h');
    assert.equal(formatGpsAge(10800), '3 h');
});

test('the note warns exactly when packets are left without a position', () => {
    const texts = ['> on, active, 7 sats 3s ago, continuous', '> on, active, 7 sats 45s ago, continuous',
        '> on, waiting, 5 sats 4m ago, periodic (300s)', '> on, active, no fix, continuous',
        '> off, continuous', 'Error, gps provider not found', 'Unknown command'];
    for (const t of texts) {
        const s = parseGpsStatus(t), n = gpsNote(s);
        assert.equal(n.warn, isGpsStale(s), t);
        assert.equal(n.text.startsWith('⚠'), n.warn, t);
    }
    assert.equal(gpsNote(parseGpsStatus(texts[0])).text, 'GPS 7 sats');
    assert.equal(gpsNote(parseGpsStatus(texts[1])).text, '⚠ GPS fix 45 s old');
    assert.equal(gpsNote(parseGpsStatus(texts[2])).text, '⚠ GPS fix 4 min old');
    assert.equal(gpsNote(parseGpsStatus(texts[3])).text, '⚠ no GPS fix');
    assert.match(gpsNote(parseGpsStatus(texts[6])).text, /older firmware/);
    assert.equal(gpsNote(null), null);
});

// --- asking, and holding packets for a current reading ----------------------------

// A radio connection with a clock of its own. `sent` lists what was asked,
// `got` the packets handed over: [frame, arrival time, the position it gets].
function rig(over = {}) {
    const r = { t: 1_000_000, sent: [], got: [], pos: 'P0', can: true, wants: true };
    const stamp = () => isGpsStale(r.dp.gps()) ? null : r.pos;
    r.dp = new DevicePosition({
        now: () => r.t,
        canAsk: () => r.can,
        wantsGps: () => r.wants,
        sendPosition: () => r.sent.push('pos'),
        sendGps: () => r.sent.push('gps'),
        deliver: (frame, at) => r.got.push([frame, at - 1_000_000, stamp()]),
        ...over,
    });
    r.asked = () => r.sent.splice(0);
    r.position = p => { r.pos = p; r.dp.gotPosition(p); };
    r.packet = f => { if (!r.dp.hold(f)) r.got.push([f, r.t - 1_000_000, stamp()]); };
    return r;
}

const OK7 = '> on, active, 7 sats 1s ago, continuous';
const LOST = '> on, active, 5 sats 4m ago, continuous', FOUND = '> on, active, 8 sats 0s ago, continuous';

test('asked once a second, every fifth question or so is about the GPS', () => {
    const r = rig();
    const log = [];
    for (let i = 0; i < 12; i++) {
        r.dp.ask();
        for (const q of r.asked()) {
            log.push(q);
            r.t += 80;
            if (q === 'gps') { r.dp.gotGps(OK7); assert.deepEqual(r.asked(), ['pos'], 'the GPS reply asks for the position'); }
            r.position('P' + i);
        }
        r.t += 920;
    }
    assert.deepEqual(log, ['gps', 'pos', 'pos', 'pos', 'pos', 'gps', 'pos', 'pos', 'pos', 'pos', 'gps', 'pos']);
});

test('no question about the GPS when it does not matter, none at all while busy', () => {
    const r = rig();
    r.wants = false;
    r.dp.ask();
    assert.deepEqual(r.asked(), ['pos']);
    r.can = false; r.wants = true;
    r.dp.ask();
    assert.deepEqual(r.asked(), []);
});

test('an unanswered question about the GPS is repeated after 10 s, the position asked for meanwhile', () => {
    const r = rig();
    r.dp.ask();
    assert.deepEqual(r.asked(), ['gps']);
    const log = [];
    for (let i = 1; i <= 11; i++) { r.t += 1000; r.dp.ask(); const q = r.asked(); assert.equal(q.length, 1); log.push(q[0]); }
    assert.equal(log.indexOf('gps'), 10);
});

test('the age of the fix goes on growing between replies', () => {
    const r = rig();
    assert.equal(r.dp.gps(), null);
    r.dp.gotGps('> on, active, 7 sats 28s ago, continuous');
    assert.deepEqual(r.dp.gps(), { state: 'on', ageS: 28, sats: 7 });
    r.t += 2000;
    assert.equal(isGpsStale(r.dp.gps()), false);
    r.t += 1000;
    assert.equal(r.dp.gps().ageS, 31);
    assert.equal(isGpsStale(r.dp.gps()), true);
    r.t -= 60000;                                  // the phone's clock was set back
    assert.equal(r.dp.gps().ageS, 28);
});

test('older firmware is asked again only once a minute', () => {
    const r = rig();
    r.dp.gotGps('Unknown command');
    assert.deepEqual(r.dp.gps(), { state: 'unsupported' });
    r.asked();
    let after = null;
    for (let i = 1; i <= 70 && after == null; i++) { r.t += 1000; r.dp.ask(); if (r.asked()[0] === 'gps') after = i; }
    assert.equal(after, 60);
});

test('signal lost and found: the new fix counts only with a position from after it', () => {
    const r = rig(), stale = () => isGpsStale(r.dp.gps());
    r.dp.gotGps(LOST); r.position('tunnel');
    r.t += 1000; r.asked();
    r.dp.gotGps(FOUND);
    assert.deepEqual(r.asked(), ['pos']);
    assert.ok(stale(), 'the position we have is from before');
    r.t += 100; r.position('tunnel');
    assert.ok(stale(), 'the radio may not have updated the one it reports');
    r.t += 100; r.position('road');
    assert.deepEqual(r.dp.gps(), { state: 'on', ageS: 0, sats: 8 }, 'now it has');

    // Found again on the very same spot, which looks like no update at all.
    r.dp.gotGps(LOST); r.position('bench');
    r.t += 1000; r.dp.gotGps(FOUND);
    r.t += 100; r.position('bench');
    r.t += 800; r.dp.gotGps(FOUND);
    r.t += 100; r.position('bench');
    assert.ok(stale(), 'not a full second yet');
    r.t += 100; r.position('bench');
    assert.ok(!stale(), 'by now the radio must have updated it');

    // The first fix after the GPS was turned on, some seconds old by now: the
    // position the radio reports is the new one already.
    r.dp.gotGps('> on, waiting, no fix, periodic (300s)');
    assert.ok(stale());
    r.dp.gotGps('> on, waiting, 6 sats 4s ago, periodic (300s)');
    assert.ok(stale());
    r.t += 100; r.position('road');
    assert.ok(!stale());

    // Found, and lost again before a position came: the next one counts from its own time.
    r.dp.gotGps('> on, active, no fix, continuous');
    r.dp.gotGps('> on, active, 4 sats 0s ago, continuous');
    r.t += 40_000; r.dp.gotGps('> on, active, 4 sats 40s ago, continuous');
    r.t += 1000; r.dp.gotGps('> on, active, 4 sats 0s ago, continuous');
    r.t += 100; r.position('tunnel');
    assert.ok(stale());

    // Found and lost again unnoticed, somewhere else: that is the old position now.
    r.dp.gotGps(LOST); r.position('bridge');
    r.t += 60_000; r.dp.gotGps('> on, active, 5 sats 40s ago, continuous'); r.position('second bridge');
    r.t += 5000; r.dp.gotGps(FOUND);
    r.t += 100; r.position('second bridge');
    assert.ok(stale());
});

test('timers stopped: the first packet after a GPS outage gets its position', () => {
    const r = rig();
    r.dp.gotGps(OK7); r.position('road'); r.asked();
    // The radio's answers to whatever is asked, `pos` being where it thinks it is.
    const answer = (gps, pos) => {
        assert.deepEqual(r.asked(), ['gps']); r.t += 50; r.dp.gotGps(gps);
        assert.deepEqual(r.asked(), ['pos']); r.t += 50; r.position(pos);
    };
    r.t += 60_000; r.packet('A'); answer('> on, active, 3 sats 45s ago, continuous', 'tunnel');
    r.t += 60_000; r.packet('B'); answer('> on, active, 3 sats 1m ago, continuous', 'tunnel');
    // For minutes now the signal has been back, but nobody asked.
    r.t += 300_000; r.packet('C'); answer(FOUND, 'valley');
    r.packet('D');
    assert.deepEqual(r.got.map(g => [g[0], g[2]]), [['A', null], ['B', null], ['C', 'valley'], ['D', 'valley']]);
});

test('a position is as old as its reading, whatever the GPS says meanwhile', () => {
    const r = rig();
    r.dp.gotGps(OK7); r.position('home'); r.asked();
    r.t += 600_000;
    r.packet('A');
    assert.deepEqual(r.asked(), ['gps']);
    r.t += 100; r.dp.gotGps(OK7);
    assert.deepEqual(r.asked(), ['pos']);            // …and this question gets lost
    assert.equal(r.dp.gps().ageS, 600);
    assert.equal(isGpsStale(r.dp.gps()), true, 'the position from home is not current');
    r.position('hill');
    assert.equal(r.dp.gps().ageS, 1);
    assert.equal(isGpsStale(r.dp.gps()), false);
});

test('a packet with a current reading is not held up', () => {
    const r = rig();
    r.position('P1');
    r.t += 3000;
    assert.equal(r.dp.hold('A'), false);
    assert.deepEqual(r.asked(), []);
});

test('a packet that finds an old reading waits for a new one', () => {
    const r = rig();
    r.dp.gotGps(OK7); r.position('home'); r.asked();
    r.t += 600_000;                                 // ten minutes with the timers asleep
    r.packet('A');
    assert.deepEqual(r.got, []);
    assert.deepEqual(r.asked(), ['gps']);
    r.t += 100; r.packet('B');
    assert.deepEqual(r.asked(), [], 'one question for all of them');
    r.t += 100; r.dp.gotGps('> on, active, 8 sats 1s ago, continuous');
    assert.deepEqual(r.asked(), ['pos']);
    assert.deepEqual(r.got, [], 'the GPS state alone is not a position');
    r.t += 100; r.position('hill');
    assert.deepEqual(r.got, [['A', 600_000, 'hill'], ['B', 600_100, 'hill']], 'in order, with their arrival times');
    assert.equal(isGpsStale(r.dp.gps()), false);
    r.packet('C');
    assert.deepEqual(r.got.at(-1), ['C', 600_300, 'hill'], 'then straight through again');
});

test('without an answer the next packet moves things on, timers or not', () => {
    const r = rig();
    r.t += 10_000; r.packet('A');
    r.t += 1000;   r.packet('B');
    assert.equal(r.got.length, 0);
    r.t += 60_000; r.packet('C');
    assert.deepEqual(r.got, [['A', 10_000, 'P0'], ['B', 11_000, 'P0']]);
    r.position('P1');
    assert.deepEqual(r.got.at(-1), ['C', 71_000, 'P1']);
});

test('without an answer the packets go through after two seconds', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
        const r = rig();
        r.t += 10_000; r.packet('A');
        r.t += 1500; mock.timers.tick(1500); r.packet('B');
        assert.equal(r.got.length, 0);
        r.t += 500; mock.timers.tick(500);
        assert.deepEqual(r.got, [['A', 10_000, 'P0'], ['B', 11_500, 'P0']]);
        // The timer of that round is spent, it doesn't cut the next one short.
        r.t += 5000; r.packet('C');
        r.position('P1');
        r.t += 5000; r.packet('D');
        r.t += 1999; mock.timers.tick(1999);
        assert.deepEqual(r.got.map(g => g[0]), ['A', 'B', 'C']);
        mock.timers.tick(1);
        assert.deepEqual(r.got.map(g => g[0]), ['A', 'B', 'C', 'D']);
    } finally { mock.timers.reset(); }
});

test('nothing is held while the radio must not be asked', () => {
    const r = rig();
    r.can = false; r.t += 60_000;
    assert.equal(r.dp.hold('A'), false);
});

test('a frame that fails does not take the others with it', () => {
    const log = [];
    const r = rig({ deliver: f => { if (f === 'bad') throw new Error('boom'); log.push(f); } });
    const err = mock.method(console, 'error', () => {});
    r.dp.hold('bad'); r.dp.hold('A'); r.dp.release();
    err.mock.restore();
    assert.deepEqual(log, ['A']);
    assert.equal(err.mock.callCount(), 1);
});

test('a new connection starts from scratch', () => {
    const r = rig();
    r.dp.gotGps('> on, active, no fix, continuous');
    r.dp.gotGps(OK7);
    r.t += 60_000; r.packet('A'); r.asked();
    r.dp.release(); r.dp.reset();
    assert.deepEqual(r.got.map(g => g[0]), ['A']);
    assert.equal(r.dp.gps(), null);
    r.position('P1');
    assert.equal(r.dp.gps(), null, 'nothing is left of the old connection');
    r.dp.ask();
    assert.deepEqual(r.asked(), ['gps']);
});
