// ChartCache — the 2D charts' time-bucket cache, extracted from app.js so its
// layers are #private and every read goes through a named method. Same model as
// the 3D map's cell cache: an in-RAM Map of time buckets (key `rawId|bIdx`),
// kept current by folding each live packet into its bucket (upsert). Time
// buckets expire exactly — a bucket covers a fixed range, so once its end
// leaves a finite Display window it is provably empty and is dropped. Disk is
// read only to BUILD a layer:
//   - base:  once per Display window (and a growth escape valve for "All"),
//   - zoom:  on zoom-in / zoom-window change (finer buckets over the window).
// Zooming OUT needs no disk at all — the base stays maintained by upserts.
//
// App-level concerns are injected (deps): column resolution/seeding, id
// precision, the Display window and frozen clock, the current zoom window, and
// the "derived" / "base rebuilt" hooks the app uses to re-render and re-seed
// Seen Repeaters. The model (CaptureModel) supplies disk reads.

export class ChartCache {
    #model;
    #deps;           // { resolveCol, idPrecision, displayCutoff, displayLifetime,
                     //   frozenAt, zoomWindow, seedColumn, onDerived, afterBaseBuild }
    #bucketCount;
    #base = null;            // incremental time-bucket cache {cells: Map, width, lo}
    #zoomLayer = null;       // finer buckets over the zoom window {cells, width, lo, from, to}
    #renderPoints = [];      // chart render array, derived from the active layer
    #sentPoints = [];        // outgoing-SNR layer (disk) — live tail lives in the app
    #sentKeys = new Set();   // what is in it (see hasSent)
    #arrTimer = null;        // coalesces bucket upserts into one array rebuild
    #building = false;       // a rebuildBase() is in flight (self-heal guard)
    #inflight = 0;           // rebuildBase() calls in flight (any caller)
    #pending = [];           // live upserts that arrived while a build was in flight
                             // or the base was missing — see rebuildBase()
    #healAt = 0;             // last self-heal attempt, to debounce retries
    #zoomBuild = 0;          // number of the last zoom-layer build started,
    #zoomBuilt = 0;          // … and of the newest one that has landed
    #zoomReads = new Set();  // those under way: the live upserts since each began
    #gen = 0;                // goes up when the layers are dropped: what is still being read for them is worth nothing

    constructor(model, { bucketCount = 1500, ...deps } = {}) {
        this.#model = model;
        this.#bucketCount = bucketCount;
        this.#deps = deps;
    }

    get hasBase() { return this.#base != null; }
    renderPoints() { return this.#renderPoints; }
    sentPoints()   { return this.#sentPoints; }
    // Is this outgoing point in the layer? (Its time doesn't tell: a point may
    // still have been waiting to be saved when the layer was read.)
    hasSent(p)     { return this.#sentKeys.has(p.label + '|' + p.time); }
    renameCol(oldKey, newKey) { for (const p of this.#sentPoints) if (p.col === oldKey) p.col = newKey; }

    // Re-establish the wide/All bucket cache if it is missing during live
    // capture. That cache is the ONLY source the charts read in a wide window,
    // and upsert() cannot fold into a null base — so if a build ever fails or is
    // dropped, nothing else would rebuild it until the next Display change,
    // freezing the charts while disk and the 3D map keep filling. Self-heal,
    // debounced and non-overlapping, so capture recovers on its own.
    ensureBase() {
        if (!this.#model.ready || this.#building) return;
        if (Math.abs(Date.now() - this.#healAt) < 1000) return;   // (the clock may be set back)
        this.#healAt = Date.now();
        this.#building = true;
        this.rebuildBase().finally(() => { this.#building = false; });
    }

    async rebuildBase() {
        if (!this.#model.ready) return;
        this.#inflight++;
        try { await this.#rebuildBase(); }
        finally {
            this.#inflight--;
            // Every queued point is now either inside a committed scan or was
            // replayed on top of it (see below) — drop the queue once no build
            // that might still need it is running.
            if (this.#inflight === 0 && this.#base) this.#pending = [];
        }
    }

    async #rebuildBase() {
        // Snapshot point T, taken BEFORE the flush: every live observation that
        // exists by T (time ≤ T) is in the write buffer this flush drains, so a
        // scan bounded by T sees it. Observations after T may or may not reach
        // disk before the scan runs — so the scan excludes them (upper bound T)
        // and they are replayed from #pending after the build instead. Before
        // this, a point arriving mid-build was dropped by upsert() (no base)
        // AND missed by the scan, vanishing from the chart until the next
        // Display change.
        const snapshotAt = Date.now();
        // Standalone callers (escape valve, self-heal) may have unflushed writes;
        // flush so the rebuilt base includes the packets that triggered it.
        await this.#model.flush();
        // Pin the window this build is for; if Display changes while we await disk
        // a newer build owns the base, so discard this (possibly different-window)
        // result rather than clobbering it.
        const lifetime = this.#deps.displayLifetime(), gen = this.#gen;
        // Bucket over the same window the charts actually render: [from, nowRef].
        // nowRef is the frozen chart clock (import / paused) or live now. Bounding
        // the upper edge matters because bucketObs derives the bucket width from
        // the queried span: with an unbounded `to`, any obs newer than nowRef
        // would stretch the width, collapsing all in-view points into a couple of
        // buckets. Using nowRef for `from` too keeps the window consistent with
        // the frozen clock.
        const nowRef = this.#deps.frozenAt() ?? snapshotAt;
        const from = isFinite(lifetime) ? nowRef - lifetime : -Infinity;
        try {
            const read = await this.#read(from, nowRef, Infinity);
            if (this.#deps.displayLifetime() !== lifetime || gen !== this.#gen) return;
            this.#base = this.#layer(read, this.#pending);
            const cells = this.#base.cells;
            // Seed canonical repeater columns from the disk buckets, applying the
            // same promote/merge as live ingest. Without this, a node seen at
            // several path-prefix lengths (e.g. 11 / 1122 / 112233) splits into
            // one bare column PER length whenever its live column has aged out of
            // the RAM window — the read-only resolver maps each unmatched prefix
            // to itself. Shortest-first so a short prefix promotes into the
            // longer label. Twice, as only then all are known that it may be.
            const seedRaw = new Set();
            for (const b of cells.values()) {
                if (b.rawId && b.rawId !== 'direct' && b.rawId !== 'unknown') seedRaw.add(b.rawId);
            }
            const ids = [...seedRaw].sort((a, c) => this.#deps.idPrecision(a) - this.#deps.idPrecision(c));
            for (const r of [...ids, ...ids]) this.#deps.seedColumn(r);
            const sent = [];
            await this.#model.eachSent(from, nowRef, r =>
                sent.push({ time: r.time, snr: r.snr, col: this.#deps.resolveCol(r.rawId), label: r.label }));
            this.#sentPoints = sent;
            this.#sentKeys = new Set(sent.map(p => p.label + '|' + p.time));
            this.derive();
            this.#deps.afterBaseBuild();
        } catch (e) {
            console.warn('Chart base build failed:', e);
        }
    }

    // The buckets of the packets up to `now` from disk, and those after it (up to
    // `to`) one by one: packets from the future (the clock was ahead).
    async #read(from, now, to) {
        const later = [];
        const read = await this.#model.bucketObs(from, Math.min(now, to), this.#bucketCount);
        if (to > now) await this.#model.eachObs(now + 1, to, o => { later.push(o); });
        return { ...read, later, now, to };
    }

    // A layer of what has been read and of the live packets that have come since.
    // (These may be among the later ones from disk, too.)
    #layer({ buckets, width, lo, later, now, to }, live) {
        const layer = { cells: new Map(), width, lo };
        for (const b of buckets) layer.cells.set(b.rawId + '|' + b.bIdx, b);
        const key = (time, rawId, hash) => `${time}|${rawId}|${hash ?? ''}`;
        const queued = new Set(live.map(p => key(p[0], p[3], p[5])));
        for (const o of later) if (!queued.has(key(o.time, o.rawId, o.hash))) this.#fold(layer, o.time, o.snr, o.rssi, o.rawId, null, o.hash);
        for (const p of live) if (p[0] > now && p[0] <= to) this.#fold(layer, ...p);
        return layer;
    }

    // Finer buckets over the (padded) zoom window, so zooming in reveals real
    // detail instead of magnifying the base's coarse buckets. The ±1-span pad
    // gives the decimator a neighbour point outside each edge for the
    // edge-crossing connecting lines (the clip trims the overshoot).
    async rebuildZoomLayer() {
        const z = this.#deps.zoomWindow();
        if (!z || !this.#model.ready) return;
        const zspan = z.tMax - z.tMin, from = z.tMin - zspan, to = z.tMax + zspan;
        const build = ++this.#zoomBuild, gen = this.#gen;
        const now = Date.now(), live = [];   // (see #rebuildBase)
        this.#zoomReads.add(live);
        try {
            await this.#model.flush();   // (or the packets of the last second would be missing)
            const read = await this.#read(from, now, to);
            if (build < this.#zoomBuilt || gen !== this.#gen) return;   // overtaken by one for a later window
            this.#zoomBuilt = build;
            this.#zoomLayer = { ...this.#layer(read, live), from, to };
            this.derive();
        } catch (e) {
            console.warn('Chart zoom-layer build failed:', e);
        } finally {
            this.#zoomReads.delete(live);
        }
    }

    // Has the zoom window, which may move on with the time, left the zoom layer?
    // Not for a while: that is three times as wide, and live packets are added to
    // it. (Over many hours, reading it takes longer than until the next tick.)
    get zoomLeft() {
        const z = this.#deps.zoomWindow(), l = this.#zoomLayer;
        return !!z && !this.#zoomReads.size && !(l && l.from <= z.tMin && l.to >= z.tMax);
    }

    dropZoomLayer() { this.#zoomLayer = null; }

    // Display window changed: both layers are for the old window — drop them so
    // the follow-up rebuild owns the base (render points stay until it lands).
    dropLayers() { this.#gen++; this.#base = null; this.#zoomLayer = null; }

    // Fold one live observation into the bucket layers (base always, the zoom
    // layer when the time falls inside it).
    upsert(time, snr, rssi, rawId, type = null, hash = null) {
        // While a build is in flight (or the base is missing, awaiting one),
        // remember the point: the build's disk scan may not include it — see
        // #rebuildBase. Bounded by build duration; the cap is a safety net.
        if ((this.#inflight > 0 || !this.#base) && this.#model.ready && this.#pending.length < 200_000)
            this.#pending.push([time, snr, rssi, rawId, type, hash]);
        for (const live of this.#zoomReads) live.push([time, snr, rssi, rawId, type, hash]);
        const zl = this.#zoomLayer;   // (read sooner than the base: nothing would add the packet to it later)
        if (zl && time >= zl.from && time <= zl.to) this.#fold(zl, time, snr, rssi, rawId, type, hash);
        if (!this.#base) { this.ensureBase(); return; }   // self-heal; replayed from #pending
        const bIdx = this.#fold(this.#base, time, snr, rssi, rawId, type, hash);
        // "All" keeps a fixed bucket width from its build, so a long session can
        // outgrow the bucket budget — rebuild once with a wider bucket when the
        // index runs 3x past it. (Finite windows slide: the index grows but the
        // live bucket count stays ~constant via expiry, so no rebuild is needed.)
        if (!isFinite(this.#deps.displayLifetime()) && bIdx > this.#bucketCount * 3) {
            this.#base = null;
            this.ensureBase();
            return;
        }
        this.scheduleDerive();
    }

    // Fold one observation into a bucket layer; returns its bucket index.
    #fold(layer, time, snr, rssi, rawId, type = null, hash = null) {
        const bIdx = Math.floor((time - layer.lo) / layer.width);
        const key = rawId + '|' + bIdx;
        let g = layer.cells.get(key);
        if (!g) {
            g = { rawId, bIdx, time: layer.lo + bIdx * layer.width + Math.floor(layer.width / 2),
                  count: 0, snrMin: null, snrMax: null, snrSum: 0, snrN: 0,
                  rssiMin: null, rssiMax: null, rssiSum: 0, rssiN: 0,
                  lastSnrT: -Infinity, lastSnr: null, lastRssiT: -Infinity, lastRssi: null };
            layer.cells.set(key, g);
        }
        g.count++;
        // A bucket holding exactly one reception stands for a single packet —
        // carry its exact time, type and hash (the tooltip shows ms + the type
        // badge; a chart click opens the packet's detail). A second reception
        // makes it a cluster — drop all three.
        if (g.count === 1) { g.exactTime = time; g.type = type ?? null; g.hash = hash ?? null; }
        else { g.exactTime = null; g.type = null; g.hash = null; }
        if (snr != null) {
            g.snrSum += snr; g.snrN++;
            if (g.snrMin == null || snr < g.snrMin) g.snrMin = snr;
            if (g.snrMax == null || snr > g.snrMax) g.snrMax = snr;
            if (time >= (g.lastSnrT ?? -Infinity)) { g.lastSnrT = time; g.lastSnr = snr; }
        }
        if (rssi != null) {
            g.rssiSum += rssi; g.rssiN++;
            if (g.rssiMin == null || rssi < g.rssiMin) g.rssiMin = rssi;
            if (g.rssiMax == null || rssi > g.rssiMax) g.rssiMax = rssi;
            if (time >= (g.lastRssiT ?? -Infinity)) { g.lastRssiT = time; g.lastRssi = rssi; }
        }
        return bIdx;
    }

    scheduleDerive() {
        if (this.#arrTimer) return;
        this.#arrTimer = setTimeout(() => { this.#arrTimer = null; this.derive(); }, 200);
    }

    // Derive the render array from the active bucket layer: avg point per
    // bucket, plus min/max spread once a bucket holds >1 packet. Also purges
    // base buckets that expired from a finite Display window (exact — the
    // bucket's whole time range is past the cutoff).
    derive() {
        const base = this.#base;
        if (!base) return;
        const cutoff = this.#deps.displayCutoff();
        if (cutoff) {
            for (const [k, b] of base.cells) {
                if (base.lo + (b.bIdx + 1) * base.width < cutoff) base.cells.delete(k);
            }
        }
        // Use the zoom layer only while it actually covers the current zoom
        // window — after a pan/zoom change the stale layer would be missing the
        // newly exposed range, so fall back to the (complete, coarser) base
        // until the rebuilt layer lands.
        const zl = this.#zoomLayer;
        const z = this.#deps.zoomWindow();
        const layer = (z && zl && zl.from <= z.tMin && zl.to >= z.tMax) ? zl : base;
        const cps = [];
        for (const b of layer.cells.values()) {
            const col = this.#deps.resolveCol(b.rawId);
            const snrAvg  = b.snrN  ? b.snrSum  / b.snrN  : null;
            const rssiAvg = b.rssiN ? b.rssiSum / b.rssiN : null;
            // Single-reception bucket (count 1, live-folded): expose the packet's
            // exact time and type so the tooltip can show ms + the type badge.
            // Disk-loaded or clustered buckets lack exactTime, so they fall back
            // to the bucket time and show neither.
            const single = b.count === 1 && b.exactTime != null;
            cps.push({ time: single ? b.exactTime : b.time, snr: snrAvg, rssi: rssiAvg,
                       col, rawId: b.rawId, _bucket: true, count: b.count,
                       type: single ? b.type : undefined, hash: single ? b.hash : undefined,
                       _exactTime: single });
            if (b.count > 1) {
                if (b.snrMin != null) cps.push({ time: b.time, snr: b.snrMin, rssi: b.rssiMin, col, rawId: b.rawId, _bucket: true, count: b.count });
                if (b.snrMax != null) cps.push({ time: b.time, snr: b.snrMax, rssi: b.rssiMax, col, rawId: b.rawId, _bucket: true, count: b.count });
            }
        }
        cps.sort((a, b) => a.time - b.time);
        this.#renderPoints = cps;
        this.#deps.onDerived();
    }

    // Per-column aggregate over the base buckets (count, maxes, true last
    // SNR/RSSI by their own observation times, min id precision). These are the
    // numbers of the Display window; Seen Repeaters shows them, and is re-seeded
    // from them after the RAM window ages out. Returns null when there is no base.
    aggregateRepeaterStats() {
        const base = this.#base;
        if (!base) return null;
        const agg = new Map(), cols = new Map(), cutoff = this.#deps.displayCutoff();
        for (const b of base.cells.values()) {
            if (cutoff && base.lo + (b.bIdx + 1) * base.width < cutoff) continue;   // expired (see derive)
            let col = cols.get(b.rawId);
            if (col === undefined) cols.set(b.rawId, col = this.#deps.resolveCol(b.rawId));
            let a = agg.get(col);
            if (!a) {
                a = { count: 0, lastSeen: -1, maxSnr: null, maxRssi: null,
                      lastSnr: null, lastRssi: null, minPrecision: Infinity,
                      _lastSnrT: -Infinity, _lastRssiT: -Infinity };
                agg.set(col, a);
            }
            a.count += b.count;
            if (b.snrMax  != null && (a.maxSnr  == null || b.snrMax  > a.maxSnr))  a.maxSnr  = b.snrMax;
            if (b.rssiMax != null && (a.maxRssi == null || b.rssiMax > a.maxRssi)) a.maxRssi = b.rssiMax;
            // (b.time is the middle of the bucket, which may be hours wide.)
            const last = Math.max(b.lastSnrT ?? -Infinity, b.lastRssiT ?? -Infinity);
            const seen = isFinite(last) ? last : b.exactTime ?? b.time;
            if (seen > a.lastSeen) a.lastSeen = seen;
            // True last SNR/RSSI: the newest actual reading across buckets, each
            // tracked by its own observation time, exactly as live ingestion
            // keeps the last non-null value per metric.
            if (b.lastSnr  != null && b.lastSnrT  > a._lastSnrT)  { a._lastSnrT  = b.lastSnrT;  a.lastSnr  = b.lastSnr; }
            if (b.lastRssi != null && b.lastRssiT > a._lastRssiT) { a._lastRssiT = b.lastRssiT; a.lastRssi = b.lastRssi; }
            const prec = this.#deps.idPrecision(b.rawId);
            if (prec < a.minPrecision) a.minPrecision = prec;
        }
        return agg;
    }

    // The ids that the packets of the Display window have come with.
    rawIds() {
        const base = this.#base, cutoff = this.#deps.displayCutoff(), ids = new Set();
        if (base) for (const b of base.cells.values()) if (!cutoff || base.lo + (b.bIdx + 1) * base.width >= cutoff) ids.add(b.rawId);
        return ids;
    }

    clear() {
        this.#gen++;
        this.#pending = [];
        this.#renderPoints = [];
        this.#sentPoints = [];
        this.#sentKeys = new Set();
        this.#base = null;
        this.#zoomLayer = null;
        clearTimeout(this.#arrTimer); this.#arrTimer = null;
    }
}
