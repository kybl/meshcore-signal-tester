// The position of the phone — or of the computer the browser runs on: may it
// still be stamped onto a packet?
//
// A position that is no longer updated doesn't say so. On Android, in the app
// as well as in a browser, one comes about every second, so silence means that
// the GPS has lost the signal, or that location was switched off. On a computer
// the browser reports a position again only when it changes, so there silence
// means nothing, except that a page behind another tab gets no updates at all.
//
// No DOM here — unit-tested in test/phone-position.test.js.

import { formatGpsAge } from './device-position.js?v=3';

// How old a position may be: as with the radio's GPS if we were on the move
// when the updates stopped, longer if we weren't (weak reception indoors).
export const MAX_AGE_S       = 30;
export const MAX_AGE_STILL_S = 120;

// Android gives an app that is allowed only the approximate location a point
// up to a few km away, and says ±2000 m.
export const MAX_ERROR_M = 1000;

// On the move: this far from where we were two minutes ago or since then, and
// more than the reported errors can explain. A slow walk is enough.
const MOVED_M  = 30;
const TRACK_MS = 120000;

const metres = (a, b) => Math.hypot(
    (a.lat - b.lat) * 111320,
    (a.lon - b.lon) * 111320 * Math.cos(a.lat * Math.PI / 180));

export class PhonePosition {
    // android:   on Android (in the app or in a browser), not on a computer
    // resting(): Android has found that the phone is lying still (it may turn the GPS off then)
    constructor({ android = false, resting = () => false, now = Date.now } = {}) {
        this.d = { android, resting, now };
        this._track = [];       // { lat, lon, accuracy, at } of the last two minutes, newest last
        this._roughM = null;    // error of the newest position, if that is too large to use it
        this._lostAt = null;    // since when no updates come (computer)
        this._failed = false;   // …and that because the position couldn't be found any more
    }

    // Is a new position too rough to be of any use? A phone can do better, if
    // it is allowed to. For a computer it may be all there is.
    tooRough(accuracy) {
        this._roughM = this.d.android && accuracy > MAX_ERROR_M ? accuracy : null;
        return this.rough;
    }

    get rough() { return this._roughM != null; }

    // A new position, measured at `at`.
    got({ lat, lon, accuracy = 0 }, at = this.d.now()) {
        this._lostAt = null;
        this._failed = false;
        const known = this._track.filter(p => p.at <= at), recent = known.filter(p => at - p.at <= TRACK_MS);
        // After a gap, the last one before it tells whether we have moved. (Not
        // on a computer: that may have been moved long ago.)
        if (this.d.android && recent.length < known.length) recent.unshift(known[known.length - 1 - recent.length]);
        this._track = [...recent, { lat, lon, accuracy, at }];
    }

    // The browser reports no positions until the next got(): the page is hidden
    // or, `failed`, the position can't be found any more. The latter may well be
    // because the computer isn't where it was.
    lost(failed = false) {
        this._lostAt ??= this.d.now();
        this._failed ||= failed;
    }

    // Is the last position good enough to say where we are now?
    isCurrent() {
        const last = this._track[this._track.length - 1];
        if (!last) return false;
        const { android, resting, now } = this.d;
        const since = android ? last.at : this._lostAt;
        if (since == null) return true;
        // (A clock that was set back doesn't make a position newer.)
        const ageS = Math.abs(now() - since) / 1000;
        if (ageS <= MAX_AGE_S) return true;
        // (If a computer hadn't reported a new position for a while before the
        // updates stopped, it wasn't on the move any more.)
        if (since - last.at <= TRACK_MS && this._moving(last)) return false;
        // Behind another tab, a computer that wasn't moving is still where it was.
        return ageS <= MAX_AGE_STILL_S || (android ? resting() : !this._failed);
    }

    _moving(last) {
        return this._track.some(p => metres(p, last) > Math.max(MOVED_M, 2 * p.accuracy, 2 * last.accuracy));
    }

    // Why packets get no position now: { text, why }, text for the note next to
    // the "Packet position from" setting. Null if they do get one.
    note() {
        if (this.isCurrent()) return null;
        if (this.rough) return {
            text: `⚠ position ±${Math.round(this._roughM / 1000)} km`,
            why: 'the position is known only approximately',
        };
        const last = this._track[this._track.length - 1];
        if (last) return {
            text: `⚠ position ${formatGpsAge(Math.floor(Math.abs(this.d.now() - last.at) / 1000))} old`,
            why: 'the last phone/browser position is too old',
        };
        return { text: '⚠ no position', why: 'no phone/browser GPS fix (location not enabled, or no fix yet)' };
    }
}
