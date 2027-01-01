// ContactsDirectory — the one owner of the synced contact list, extracted from
// app.js where the map, prefix matching, persistence and the incremental-sync
// marker were spread over ~30 sites. It holds, as #private state:
//
//   • the entries map  (pubKeyFullHex → {name, type, lat, lon, lastAdvert,
//     lastmod, pubKeyFullHex}), fed by the device contact sync, adverts and
//     CSV import (the last two with `knownAt`, when that was known, by our clock);
//   • the incremental-sync markers (lastmod), one PER COMPANION (keyed by its
//     public key): the value is a timestamp from that radio's own clock and
//     means "you already sent me everything up to here" — sending companion
//     A's marker to companion B made B skip all its older contacts. Advanced
//     ONLY when a full list completed (END_OF_CONTACTS), never per contact (an
//     interrupted fetch must not make later reconnects skip the missing tail);
//   • the debounced persistence to the session store (KV 'contacts'), so
//     contacts survive a reload / renderer-crash rebuild.
//
// The lookup helpers are collision-aware: a column key may be a short prefix,
// a promoted longer prefix, or an "a/b" collision label — byPrefix() matches
// contacts for EITHER component (the literal "a/b" never startsWith-matches a
// pubkey), and colForPubKey() maps a full key back to the most specific live
// column. Unit-tested in test/contacts-directory.test.js.

import * as ColumnKey from './column-key.js?v=4';

export class ContactsDirectory {
    #entries = new Map();
    #lastmodByDevice = new Map();   // companion pubkey hex → lastmod
    #readByDevice = new Map();      // companion pubkey hex → when its whole list was read
    #persistTimer = null;
    #deps;   // { ready: () => bool, persist: payload => void, onCountChanged: () => void }

    constructor(deps) { this.#deps = deps; }

    get size()    { return this.#entries.size; }

    // Incremental-sync marker for one companion. An unknown device (or none
    // identified yet) gets 0 = full sync — correct, just slower.
    lastmodFor(deviceKey) { return (deviceKey && this.#lastmodByDevice.get(deviceKey)) || 0; }
    // A companion has sent everything it has above the marker. `newest`: the
    // time of the newest contact sent, 0 if there was none.
    // A radio whose clock has started anew gives contacts old times, and they'd
    // never come: so 0 makes the next connection read the whole list again. Once
    // a day will do, though: it can take 20 s.
    synced(deviceKey, newest, now = Date.now()) {
        if (!deviceKey) return;
        if (!this.lastmodFor(deviceKey)) this.#readByDevice.set(deviceKey, now);   // this was the whole list
        if (newest || now - (this.#readByDevice.get(deviceKey) ?? 0) > 24 * 3600e3) this.#lastmodByDevice.set(deviceKey, newest);
        this.schedulePersist();
    }

    get(pubKeyFullHex) { return this.#entries.get(pubKeyFullHex); }
    has(pubKeyFullHex) { return this.#entries.has(pubKeyFullHex); }
    values()           { return this.#entries.values(); }

    // Insert/replace one contact: updates the count UI and schedules the
    // debounced persist. Merging with an existing entry is the caller's job
    // (each source keeps its own precedence rules — see the advert handler).
    put(contact) {
        this.#entries.set(contact.pubKeyFullHex, contact);
        this.#deps.onCountChanged();
        this.schedulePersist();
    }

    // Restore from the session store on startup — deliberately does NOT
    // re-persist what was just read.
    restore(saved) {
        if (!saved || !Array.isArray(saved.entries)) return;
        for (const c of saved.entries) if (c?.pubKeyFullHex) this.#entries.set(c.pubKeyFullHex, c);
        // A legacy single `lastmod` (pre-1.3.2) has no device attached — it is
        // dropped, costing one full sync, rather than applied to the wrong radio.
        if (saved.lastmodByDevice && typeof saved.lastmodByDevice === 'object') {
            for (const [k, v] of Object.entries(saved.lastmodByDevice))
                if (Number.isFinite(v)) this.#lastmodByDevice.set(k, v);
        }
        for (const [k, v] of Object.entries(saved.readByDevice ?? {})) if (Number.isFinite(v)) this.#readByDevice.set(k, v);
        this.#deps.onCountChanged();
    }

    // Persist (debounced) so contacts survive a reload; the sync marker is
    // saved too, so a reconnect resumes from it instead of re-pulling the list.
    schedulePersist() {
        if (!this.#deps.ready()) return;
        clearTimeout(this.#persistTimer);
        this.#persistTimer = setTimeout(() => {
            this.#deps.persist({
                entries: [...this.#entries.values()],
                lastmodByDevice: Object.fromEntries(this.#lastmodByDevice),
                readByDevice: Object.fromEntries(this.#readByDevice),
            });
        }, 1000);
    }

    // Wipe everything and cancel any pending persist, so it can't re-write the
    // contacts after the session store has been cleared.
    clear() {
        this.#entries.clear();
        this.#lastmodByDevice.clear();
        this.#readByDevice.clear();
        clearTimeout(this.#persistTimer); this.#persistTimer = null;
    }

    // ---- collision-aware lookups --------------------------------------------

    // All contacts whose pubkey starts with any component of the column key
    // ("a/b" matches contacts for either a or b).
    byPrefix(colKey) {
        const segs = ColumnKey.components(colKey).map(s => s.toLowerCase());
        if (!segs.length) return [];
        const out = [];
        for (const [key, val] of this.#entries)
            if (segs.some(p => key.startsWith(p))) out.push(val);
        // In the order of the ids in the label ("5E11/5E22"), not of their arrival.
        return out.sort((a, b) => (a.pubKeyFullHex < b.pubKeyFullHex ? -1 : 1));
    }

    // Display name for a column: the single match's name, or "a / b" for a
    // collision column with several matching contacts.
    nameForCol(colKey) {
        const matches = this.byPrefix(colKey);
        if (!matches.length) return null;
        if (matches.length === 1) return matches[0].name ?? null;
        return matches.map(c => c.name ?? '?').join(' / ');
    }

    // The column's contacts that can be shown on the map (a position is
    // required; a name is NOT — a nameless node still has a place) — drives
    // the eye/pushpin buttons and "Show all repeaters".
    gpsFor(colKey) {
        return this.byPrefix(colKey).filter(c => c.lat !== 0 || c.lon !== 0);
    }

    // Every positioned contact matching ANY of the given columns,
    // deduplicated by pubkey (a name is not required — see gpsFor).
    withGps(colKeys) {
        const out = [];
        const seen = new Set();
        for (const col of colKeys) {
            for (const c of this.byPrefix(col)) {
                if (!seen.has(c.pubKeyFullHex) && (c.lat !== 0 || c.lon !== 0)) {
                    seen.add(c.pubKeyFullHex);
                    out.push(c);
                }
            }
        }
        return out;
    }

    // Map a contact's full public key back to the live repeater column it
    // belongs to. Columns are keyed by a short hash *prefix* (often 2 hex
    // chars, sometimes promoted longer, or an "a/b" collision key) — NOT by a
    // fixed 6-char pubkey slice; keying a pinned marker off slice(0,6) selects
    // a phantom column that matches no data. Picks the longest (most specific)
    // matching component; returns the ORIGINAL key (columns are upper-case,
    // pubkeys lower-case) so it still matches the rx data / selection exactly.
    // Null when no current column matches.
    colForPubKey(pubKeyHex, columns) {
        if (!pubKeyHex) return null;
        const pk = pubKeyHex.toLowerCase();
        let bestKey = null, bestLen = -1;
        for (const key of columns) {
            for (const seg of key.split('/')) {
                if (seg === 'direct' || seg === 'unknown') continue;
                const s = seg.toLowerCase();
                if (s && pk.startsWith(s) && s.length > bestLen) {
                    bestKey = key; bestLen = s.length;
                }
            }
        }
        return bestKey;
    }
}
