// Unit tests for ConnectionState + ReconnectController (connection-state.js)
// — the connection lifecycle that used to be ~8 loose flags on the app object.
// The reconnect cycle runs on injected fake timers, so the whole
// try/backoff/give-up schedule is driven synchronously. `node --test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionState, ReconnectController } from '../connection-state.js';

// ---- ConnectionState ---------------------------------------------------------

test('attempt lifecycle: BLE implies companion, serial detects later', () => {
    const c = new ConnectionState();
    assert.equal(c.transportKind, null);
    assert.equal(c.mode, null);
    c.beginAttempt('ble');
    assert.equal(c.transportKind, 'ble');
    assert.equal(c.mode, 'companion');
    c.drop();
    c.beginAttempt('serial');
    assert.equal(c.mode, null, 'serial mode unknown until detection');
    c.setMode('repeater');
    assert.equal(c.mode, 'repeater');
});

test('drop before finalise is never a surprise', () => {
    const c = new ConnectionState();
    c.beginAttempt('ble');
    assert.equal(c.drop(), false, 'attempt failed / user cancelled — no alarm');
    assert.equal(c.lastDropWasSurprise, false);
    assert.equal(c.transportKind, null);
    assert.equal(c.mode, null);
});

test('established + uninitiated drop = surprise; intentional = not', () => {
    const c = new ConnectionState();
    c.beginAttempt('ble');
    c.finalise();
    assert.equal(c.established, true);
    assert.equal(c.drop(), true, 'surprise');
    assert.equal(c.lastDropWasSurprise, true, 'remembered for adapter-on');
    assert.equal(c.established, false);

    c.beginAttempt('ble');
    c.finalise();
    c.intendDisconnect();
    assert.equal(c.drop(), false, 'user asked for it');
    assert.equal(c.lastDropWasSurprise, false);
});

test('mid-reconnect drops never report and never clobber the remembered surprise', () => {
    const c = new ConnectionState();
    c.beginAttempt('serial');
    c.setMode('companion');
    c.finalise();
    assert.equal(c.drop(), true);                              // the original surprise
    c.beginAttempt('serial');                                  // retry attempt fails…
    assert.equal(c.drop({ midReconnect: true }), false, 'cycle owns recovery');
    assert.equal(c.lastDropWasSurprise, true, 'original intent survives failed retries');
});

test('finalise clears the pending surprise gate and teardown intent', () => {
    const c = new ConnectionState();
    c.beginAttempt('ble'); c.finalise(); c.drop();             // surprise remembered
    c.beginAttempt('ble'); c.finalise();
    assert.equal(c.lastDropWasSurprise, false, 'fresh connection clears it');
});

test('a surprise drop is forgotten once the user connects something themselves', () => {
    const c = new ConnectionState();
    c.beginAttempt('ble'); c.finalise(); c.drop();
    c.forgetDrop();
    assert.equal(c.lastDropWasSurprise, false);
    c.beginAttempt('serial');
    c.drop();                                                  // that attempt came to nothing
    assert.equal(c.lastDropWasSurprise, false);
    c.beginAttempt('ble'); c.finalise();
    assert.equal(c.drop(), true, 'the next one is a surprise again');
    assert.equal(c.lastDropWasSurprise, true);
});

// ---- ReconnectController -------------------------------------------------------

function fakeTimers() {
    let queue = [], id = 0;
    return {
        opts: {
            setTimeoutFn:   (fn, d) => { queue.push({ id: ++id, fn, d }); return id; },
            clearTimeoutFn: tid => { queue = queue.filter(t => t.id !== tid); },
        },
        // Fire the next pending timer; returns its delay (undefined if none).
        async fire() { const t = queue.shift(); if (t) { const d = t.d; await t.fn(); return d; } },
        pending: () => queue.length,
    };
}

function harness({ backAfter = Infinity, keepGoing = false } = {}) {
    const t = fakeTimers();
    const log = { attempts: 0, starts: 0, gaveUp: 0 };
    const rc = new ReconnectController({
        attempt:        async () => { log.attempts++; },
        isBack:         () => log.attempts >= backAfter,
        onAttemptStart: () => { log.starts++; },
        onGiveUp:       () => { log.gaveUp++; },
        keepGoing:      () => keepGoing,
    }, t.opts);
    return { t, log, rc };
}

test('failing attempts: 500 ms first try, capped exponential backoff, give up after 5', async () => {
    const { t, log, rc } = harness();
    rc.start();
    assert.equal(rc.active, true);
    const delays = [];
    delays.push(await t.fire());   // try 1
    delays.push(await t.fire());   // try 2
    delays.push(await t.fire());   // try 3
    delays.push(await t.fire());   // try 4
    delays.push(await t.fire());   // try 5 → give up
    assert.deepEqual(delays, [500, 2000, 4000, 8000, 8000]);
    assert.equal(log.attempts, 5);
    assert.equal(log.gaveUp, 1);
    assert.equal(rc.active, false);
    assert.equal(t.pending(), 0, 'nothing left scheduled');
});

test('keepGoing: never gives up — slow steady retry past the fast burst', async () => {
    const { t, log, rc } = harness({ keepGoing: true });
    rc.start();
    const delays = [];
    for (let i = 0; i < 8; i++) delays.push(await t.fire());
    // Fast burst (500→8000) then a fixed 60 s cadence, forever, no give-up.
    assert.deepEqual(delays, [500, 2000, 4000, 8000, 8000, 60000, 60000, 60000]);
    assert.equal(log.gaveUp, 0, 'keepGoing must not give up');
    assert.equal(rc.active, true, 'still trying');
    assert.equal(log.attempts, 8);
});

test('keepGoing recovers when the link finally returns', async () => {
    const { t, log, rc } = harness({ keepGoing: true, backAfter: 7 });
    rc.start();
    for (let i = 0; i < 7; i++) await t.fire();   // 7th attempt "connects"
    assert.equal(rc.active, false, 'stopped once back');
    assert.equal(log.gaveUp, 0);
    assert.equal(t.pending(), 0);
});

test('success stops the cycle without the alarm', async () => {
    const { t, log, rc } = harness({ backAfter: 2 });
    rc.start();
    await t.fire();                       // try 1 fails (isBack still false)
    await t.fire();                       // try 2 succeeds
    assert.equal(rc.active, false);
    assert.equal(log.gaveUp, 0);
    assert.equal(t.pending(), 0);
});

test('already back at tick time: cancels before wasting an attempt', async () => {
    const { t, log, rc } = harness({ backAfter: 0 });   // isBack true from the start
    rc.start();
    await t.fire();
    assert.equal(log.attempts, 0);
    assert.equal(rc.active, false);
});

test('cancel clears the pending timer; start while active is a no-op', async () => {
    const { t, log, rc } = harness();
    rc.start();
    rc.start();                            // no-op — no double schedule
    assert.equal(t.pending(), 1);
    await t.fire();                        // try 1 → reschedules
    rc.cancel();
    assert.equal(rc.active, false);
    assert.equal(t.pending(), 0, 'backoff timer cleared');
    assert.equal(log.attempts, 1);
});

test('hung attempt: the timeout aborts it and the cycle keeps retrying', async () => {
    const t = fakeTimers();
    const log = { attempts: 0, aborted: 0 };
    const rc = new ReconnectController({
        // A connectGatt that never calls back: the handle exists, the promise never settles.
        attempt:          () => { log.attempts++; return new Promise(() => {}); },
        isBack:           () => false,          // a half-open handle is NOT "back"
        onAttemptStart:   () => {},
        onGiveUp:         () => {},
        onAttemptTimeout: () => { log.aborted++; },
        keepGoing:        () => true,
    }, t.opts);
    rc.start();
    const tick = t.fire();                              // try 1 starts and hangs
    await new Promise(r => setImmediate(r));
    assert.equal(t.pending(), 1, 'only the attempt timeout is pending');
    assert.equal(await t.fire(), ReconnectController.ATTEMPT_TIMEOUT_MS);
    await tick;
    assert.equal(log.aborted, 1, 'the half-open attempt was torn down');
    assert.equal(rc.active, true, 'the cycle did not end');
    assert.equal(t.pending(), 1, 'the next attempt is scheduled');
});

test('attempt that succeeds before the timeout never triggers the abort hook', async () => {
    const t = fakeTimers();
    let back = false, aborted = 0;
    const rc = new ReconnectController({
        attempt:          async () => { back = true; },
        isBack:           () => back,
        onAttemptStart:   () => {},
        onGiveUp:         () => {},
        onAttemptTimeout: () => { aborted++; },
    }, t.opts);
    rc.start();
    await t.fire();
    assert.equal(rc.active, false);
    assert.equal(aborted, 0);
    assert.equal(t.pending(), 0, 'the attempt timeout was cleared');
});

test('slow attempt that reports progress (pairing) is given more time, not aborted', async () => {
    const t = fakeTimers();
    let back = false, aborted = 0, resolveAttempt;
    const rc = new ReconnectController({
        attempt:            () => new Promise(r => { resolveAttempt = r; }),
        isBack:             () => back,
        onAttemptStart:     () => {},
        onGiveUp:           () => {},
        onAttemptTimeout:   () => { aborted++; },
        attemptProgressing: () => true,           // e.g. bondState === BONDING
    }, t.opts);
    rc.start();
    const tick = t.fire();                         // attempt starts
    await new Promise(r => setImmediate(r));
    await t.fire();                                // 20 s: still pairing → keep waiting
    await new Promise(r => setImmediate(r));
    assert.equal(aborted, 0);
    assert.equal(t.pending(), 1, 'a second wait window is armed');
    back = true; resolveAttempt();                 // user typed the PIN → connected
    await tick;
    assert.equal(aborted, 0);
    assert.equal(rc.active, false, 'success ends the cycle');
});

test('progressing attempt is still aborted after MAX_ATTEMPT_WAIT_MS', async () => {
    const t = fakeTimers();
    let aborted = 0;
    const rc = new ReconnectController({
        attempt:            () => new Promise(() => {}),
        isBack:             () => false,
        onAttemptStart:     () => {},
        onGiveUp:           () => {},
        onAttemptTimeout:   () => { aborted++; },
        attemptProgressing: () => true,
        keepGoing:          () => true,
    }, t.opts);
    rc.start();
    const tick = t.fire();
    const windows = ReconnectController.MAX_ATTEMPT_WAIT_MS / ReconnectController.ATTEMPT_TIMEOUT_MS;
    for (let i = 0; i < windows; i++) { await new Promise(r => setImmediate(r)); await t.fire(); }
    await tick;
    assert.equal(aborted, 1);
    assert.equal(rc.active, true);
});

test('kick() runs the next attempt right away while waiting, not during one', async () => {
    let attempts = 0, back = false;
    const timers = [];
    const rc = new ReconnectController({
        attempt: () => { attempts++; },
        isBack: () => back, onAttemptStart() {}, onGiveUp() {}, keepGoing: () => true,
    }, { setTimeoutFn: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
         clearTimeoutFn: t => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); } });
    rc.start();
    assert.equal(timers.at(-1).ms, ReconnectController.FIRST_DELAY_MS);
    rc.kick();
    assert.equal(timers.at(-1).ms, 0, 'kick reschedules immediately');
    rc.cancel();
    rc.kick();
    assert.equal(timers.length, 0, 'no-op when inactive');
});
