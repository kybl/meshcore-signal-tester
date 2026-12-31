// TimeWindows — the one owner of the app's three time windows and the frozen
// chart clock, extracted from app.js where the same derivations (display
// cutoff, RAM-window sizing, frozen-now fallback, select-value parsing) were
// spelled inline at ~50 call sites:
//
//   • retentionMs (Auto-remove / HASH_LIFETIME): data older than this is
//     permanently deleted; Infinity = keep everything.
//   • displayMs (Display / DISPLAY_LIFETIME): how far back the views look;
//     Infinity = "All". INVARIANT: a finite Display may not exceed a finite
//     retention — allowsDisplay() is the single place that rule lives.
//   • renderBudgetMs: how much recent history RAM must hold for rendering.
//   • frozenAt: the chart clock freezes here while not collecting (imported /
//     paused sessions render against this instead of the wall clock);
//     null = live.
//
// Pure (no DOM/browser deps) — unit-tested in test/time-windows.test.js.

export class TimeWindows {
    #retentionMs;
    #displayMs;
    #renderBudgetMs;
    #frozenAt;

    constructor({ retentionMs = 15 * 60 * 1000, displayMs = Infinity,
                  renderBudgetMs = 60 * 60 * 1000, frozenAt = Date.now() } = {}) {
        this.#retentionMs = retentionMs;
        this.#displayMs = displayMs;
        this.#renderBudgetMs = renderBudgetMs;
        this.#frozenAt = frozenAt;
    }

    get retentionMs()    { return this.#retentionMs; }
    set retentionMs(v)   { this.#retentionMs = v; }
    get displayMs()      { return this.#displayMs; }
    set displayMs(v)     { this.#displayMs = v; }
    get renderBudgetMs() { return this.#renderBudgetMs; }
    get frozenAt()       { return this.#frozenAt; }
    set frozenAt(v)      { this.#frozenAt = v; }

    // Parse an Auto-remove/Display <select> value: 'Infinity' or 'all' mean
    // unbounded; anything else is seconds.
    static msFromSelect(v) {
        return (v === 'all' || v === 'Infinity') ? Infinity : +v * 1000;
    }

    // The chart time reference: the frozen clock while not collecting, else now.
    now() { return this.#frozenAt ?? Date.now(); }

    // Display-window cutoff. 0 (falsy) = unbounded — callers use `if (cutoff)`.
    // "All" means as far back as Auto-remove keeps: what is older has been
    // deleted from the disk, so it must leave all the views as well. Nothing
    // younger, though: that goes by the wall clock, and the chart clock may be
    // ahead of it (frozen at a packet from when the device's clock was wrong).
    // Measured from the chart clock (now()), not the wall clock: while frozen
    // (paused, or a resumed/imported session) the axis ends at frozenAt, so a
    // wall-clock cutoff purged exactly the data the axis shows — reopening a
    // session the next day with Display = 1 h gave an empty chart and tables.
    displayCutoff() {
        if (isFinite(this.#displayMs)) return this.now() - this.#displayMs;
        return isFinite(this.#retentionMs) ? Math.min(this.now(), Date.now()) - this.#retentionMs : 0;
    }

    // The Display ≤ Auto-remove invariant: is a Display span of `ms` allowed
    // under the current retention? "All" (Infinity) is always allowed — it
    // simply means "as far back as Auto-remove keeps".
    allowsDisplay(ms) {
        if (!isFinite(ms) || !isFinite(this.#retentionMs)) return true;
        return ms <= this.#retentionMs;
    }

    // How much recent history to keep in RAM. Until the store finishes opening
    // there is no disk to fall back to, so keep everything that should be
    // visible (bounded by retention, else the display window, else unbounded).
    // Once ready, RAM is bounded by the render budget.
    ramWindowMs(storeReady) {
        if (!storeReady) {
            if (isFinite(this.#retentionMs)) return this.#retentionMs;
            if (isFinite(this.#displayMs)) return this.#displayMs;
            return Infinity;
        }
        const ret  = isFinite(this.#retentionMs) ? this.#retentionMs : Infinity;
        const disp = isFinite(this.#displayMs) ? this.#displayMs : 0;
        return Math.min(Math.max(disp, this.#renderBudgetMs), ret);
    }
}

// --- Timestamp display formatting ------------------------------------------
// The tables, packet detail and map/chart tooltips show packet times as bare
// HH:MM:SS, which turns ambiguous once a session spans midnight. Rule: same
// calendar day as `now` → time only; any other day → "dd/mm HH:MM:SS".
// `now` is injectable for tests; callers just omit it.

export function sameDay(a, b) {
    return a.getFullYear() === b.getFullYear()
        && a.getMonth() === b.getMonth()
        && a.getDate() === b.getDate();
}

function datePrefix(d, now) {
    if (sameDay(d, now)) return '';
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    return `${dd}/${mm} `;
}

export function formatWhen(timestamp, now = new Date()) {
    const d = new Date(timestamp);
    return datePrefix(d, now) + d.toLocaleTimeString('en-GB');
}

export function formatWhenMs(timestamp, now = new Date()) {
    const d = new Date(timestamp);
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const ms = String(d.getMilliseconds()).padStart(3, '0');
    return `${datePrefix(d, now)}${hh}:${mi}:${ss}.${ms}`;
}
