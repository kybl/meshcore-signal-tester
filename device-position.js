// The position a connected MeshCore companion reports: is it current?
//
// The position comes in SELF_INFO, the reply to CMD_APP_START — a bare lat/lon.
// A radio that has lost its GPS signal goes on sending the last position it
// had, and nothing in the frame says so. Firmware v1.19.0 added the CLI command
// "gps", whose reply does (CommonGpsPrefs.cpp):
//
//   > on, active, 7 sats 3s ago, continuous
//   > on, waiting, 7 sats 4m ago, periodic (300s)
//   > on, active, no fix, continuous
//   > on, off(hw), 7 sats 3h ago, continuous   turned off by a switch on the radio
//   > off, continuous                          off — or missing, on most boards
//   Error, gps provider not found              missing, or not seen by this firmware
//   Unknown command                            firmware older than v1.19.0
//
// The age has a single unit, rounded down: 45s, 12m, 3h.
//
// No DOM and no transport here — unit-tested in test/device-position.test.js.

// A packet gets the radio's GPS position only while the fix is at most this
// old. With a 3D fix the age stays at a second or two, so this only rides out
// short dropouts; at walking pace it means an error of some 40 m. (When the
// reception gets worse, down to a 2D fix, the radio goes on reporting its last
// 3D position for up to 5 minutes, and the age grows accordingly.)
export const GPS_MAX_AGE_S = 30;

// The question, sent as CMD_RUN_CLI_COMMAND. The firmware repeats a leading
// "xx|" tag at the start of the reply (since v1.18.0, where that command
// began), so this reply can't be mistaken for one to the console or to Radio
// tools, nor theirs for this one.
const TAG = 'st|';
export const GPS_COMMAND = TAG + 'gps';

// The text of a CLI reply when it answers GPS_COMMAND, else null.
export function gpsReplyText(text) {
    return text.startsWith(TAG) ? text.slice(TAG.length) : null;
}

const UNIT_S = { s: 1, m: 60, h: 3600 };

// The reply text as { state, ageS, sats }:
//   'on'          — GPS on; ageS = age of the last fix, null = none since power-on
//   'off'         — GPS switched off, or the board has none } the radio reports
//   'none'        — no GPS, or the firmware can't see it    } a fixed position
//   'unsupported' — firmware that doesn't know the command
//   'unknown'     — a reply this version of the app can't read
export function parseGpsStatus(text) {
    const t = String(text ?? '').trim();
    if (/^Unknown command/i.test(t)) return { state: 'unsupported' };
    if (/^Error, gps provider not found/i.test(t)) return { state: 'none' };
    if (/^> (?:off\b|on, off\(hw\))/i.test(t)) return { state: 'off' };
    const m = /^> on, [^,]*, (?:(no fix)|(-?\d+) sats (\d+)([smh]) ago)/i.exec(t);
    if (!m) return { state: 'unknown' };
    if (m[1]) return { state: 'on', ageS: null, sats: 0 };
    return { state: 'on', ageS: Number(m[3]) * UNIT_S[m[4].toLowerCase()], sats: Number(m[2]) };
}

// GPS on, but the position is too old (or there has been none) to stamp onto a
// packet. The other states are not stale: there the reported position is a
// fixed one, or can't be judged.
export function isGpsStale(status) {
    return status?.state === 'on' && (status.ageS == null || status.ageS > GPS_MAX_AGE_S);
}

export function formatGpsAge(ageS) {
    if (ageS < 60) return `${ageS} s`;
    if (ageS < 3600) return `${Math.floor(ageS / 60)} min`;
    return `${Math.floor(ageS / 3600)} h`;
}

// What to say next to the "Packet position from" setting: { text, warn, help }
// (help = key of the explanation behind the "?"), or null when there's nothing
// to say.
export function gpsNote(status) {
    switch (status?.state) {
        case 'on':
            if (status.ageS == null) return { text: '⚠ no GPS fix', warn: true, help: 'loc-warn-gps' };
            if (isGpsStale(status)) return { text: `⚠ GPS fix ${formatGpsAge(status.ageS)} old`, warn: true, help: 'loc-warn-gps' };
            return { text: `GPS ${status.sats} sat${status.sats === 1 ? '' : 's'}`, warn: false, help: 'loc-gps-ok' };
        case 'off':
            return { text: 'GPS off, fixed position', warn: false, help: 'loc-gps-fixed' };
        case 'none':
            return { text: 'no GPS reported', warn: false, help: 'loc-gps-none' };
        case 'unsupported':
            return { text: 'older firmware, GPS age unknown', warn: false, help: 'loc-gps-unknown' };
        default:
            return null;
    }
}

const GPS_ASK_MS    = 5000;    // how often to ask about the GPS…
const GPS_REASK_MS  = 60000;   // …and when the answer isn't likely to change
const GPS_REPLY_MS  = 10000;   // an unanswered question may be repeated after this
const READING_MS    = 3000;    // a packet needs a position read at most this long ago…
const HOLD_MS       = 2000;    // …and waits this long at most for a new one
const UPDATE_MS     = 1000;    // how often the radio puts the current fix into the position it reports

// Wall clock on purpose: it goes on while the phone sleeps, performance.now()
// may not. A clock set back counts as a long time, i.e. "ask again".
const longerThan = (ms, since, now) => since == null || now < since || now - since > ms;

// Asks the radio for its position and for the state of its GPS, and makes sure
// a packet isn't stamped with an outdated reading.
//
// The app asks once a second (ask()). That isn't enough: with the screen off,
// Android slows a page's timers down and within minutes stops them, while the
// radio's frames keep coming in. So a packet that finds the last reading too
// old waits for a new one (hold()). Nothing here may therefore rely on a timer
// alone.
//
// deps: now()           — ms, wall clock
//       canAsk()        — may a command be sent to the radio right now?
//       wantsGps()      — does the age of the fix matter, and can the firmware tell?
//       sendPosition()  — send CMD_APP_START; the app calls gotPosition(pos) on SELF_INFO
//       sendGps()       — send GPS_COMMAND; the app calls gotGps() on its reply
//       deliver(frame, at) — process a packet frame that arrived at `at`
export class DevicePosition {
    constructor(deps) {
        this.d = deps;
        this._held = [];        // { frame, at } waiting for a new reading, oldest first
        this._holdTimer = null;
        this.reset();
    }

    // A connection ended (call release() first — this forgets held packets).
    reset() {
        clearTimeout(this._holdTimer);
        this._held = [];
        this._readAt = null;       // when the last position arrived
        this._gpsAskedAt = null;   // when the question still waiting for its reply was sent
        this._setGps(null, null);
    }

    _setGps(gps, at) {
        this._gps = gps;           // last GPS state (parseGpsStatus) and…
        this._gpsAt = at;          // …when it arrived
        this._regained = null;     // a newer one that doesn't count yet: { gps, at, fixAt } — see gotGps
        this._lostPos = null;      // what the radio reports while its fix is too old
    }

    // What is known about the radio's GPS, with the age of the fix as of now;
    // null = nothing yet. It is the fix behind the position we have: whatever
    // the radio says about its GPS, that one is at least as old as our last
    // reading of the position.
    gps() {
        const s = this._gps;
        if (s?.state !== 'on' || s.ageS == null) return s;
        const since = t => t == null ? 0 : Math.max(0, Math.floor((this.d.now() - t) / 1000));
        return { ...s, ageS: Math.max(s.ageS + since(this._gpsAt), since(this._readAt)) };
    }

    // Ask for a new reading. When the GPS state is due as well, that question
    // goes first, and its reply sends the other one: the position should be the
    // newer of the two.
    ask() {
        if (!this.d.canAsk()) return;
        const now = this.d.now();
        if (this.d.wantsGps() && this._gpsDue(now)) {
            this._gpsAskedAt = now;
            this.d.sendGps();
        } else {
            this.d.sendPosition();
        }
    }

    _gpsDue(now) {
        if (this._gpsAskedAt != null && !longerThan(GPS_REPLY_MS, this._gpsAskedAt, now)) return false;
        const changes = !this._gps || this._gps.state === 'on' || this._gps.state === 'off';
        // (timers run a little early or late — don't miss a turn over that)
        return longerThan((changes ? GPS_ASK_MS : GPS_REASK_MS) - 500, this._gpsAt, now);
    }

    gotGps(text) {
        this._gpsAskedAt = null;
        const gps = parseGpsStatus(text), at = this.d.now();
        if (isGpsStale(this._gps) && gps.state === 'on' && !isGpsStale(gps)) {
            // The GPS has found its signal again. But the position we have is
            // still the one where it was lost, and so may the next one be, if
            // the radio hasn't updated it yet. So this counts only once we have
            // read a position that must be a newer one — see gotPosition.
            this._regained = { gps, at, fixAt: this._regained?.fixAt ?? at - gps.ageS * 1000 };
        } else {
            this._setGps(gps, at);
        }
        if (this.d.canAsk()) this.d.sendPosition();
    }

    // A position arrived. (`pos` is only compared with others.)
    gotPosition(pos) {
        this._readAt = this.d.now();
        const next = this._regained;
        // Is this one from after the signal came back? Surely when it has
        // changed: without a signal the radio keeps reporting the same one.
        // Otherwise once the radio has had the time to update it.
        if (next && (this._lostPos != null && pos !== this._lostPos
                     || longerThan(UPDATE_MS, next.fixAt, this._readAt))) this._setGps(next.gps, next.at);
        if (isGpsStale(this._gps)) this._lostPos ??= pos;
        this.release();
    }

    // A frame with a packet arrived. True = the last reading is too old, so the
    // frame waits here and comes back through deliver() once there is a new one
    // (or none came in time).
    hold(frame) {
        const now = this.d.now();
        // Without timers, the next packet is the only clock there is.
        if (this._held.length && longerThan(HOLD_MS, this._held[0].at, now)) this.release();
        if (!this._held.length) {
            if (!longerThan(READING_MS, this._readAt, now) || !this.d.canAsk()) return false;
            this._holdTimer = setTimeout(() => this.release(), HOLD_MS);
            this.ask();
        }
        this._held.push({ frame, at: now });
        return true;
    }

    // Hand over the held packets, in order of arrival.
    release() {
        clearTimeout(this._holdTimer);
        const held = this._held;
        this._held = [];
        for (const { frame, at } of held) {
            try { this.d.deliver(frame, at); }
            catch (e) { console.error('Held packet:', e); }
        }
    }
}
