// MapCache — the 3D map's spatial cell cache, extracted from app.js so its
// layers are #private and every read goes through a named method. The map
// renders from an in-RAM cell cache (per-repeater spatial grid); disk is read
// only to BUILD a layer — never periodically:
//
//  - BASE: a coarse grid over the FULL extent, built once per Display window
//    (and when the dot budget overflows). New packets upsert their cell
//    directly in RAM, so the map is current without any rescan. Because a
//    cell's representative is its MOST RECENT observation, expiry is exact:
//    when the representative leaves a finite Display window the whole cell is
//    provably empty and is dropped (push() purges the Map).
//  - DETAIL: when zoomed into a sub-region, a finer grid for the visible bbox
//    only (cheap — Morton-indexed), rebuilt on view change. Live packets
//    inside the bbox upsert this layer too. Clustering is DENSITY-driven: the
//    viewport is queried at the finest (raw) level and only coarsened while
//    the dot count exceeds the budget.
//
// App-level concerns are injected (deps): column resolution, the Display
// window, the current map view (for the dot-budget escape valve), and the two
// push hooks that hand the merged points / sent points to the Three.js map.
// The model (CaptureModel) supplies disk reads.

import * as MapLod from './maplod.js?v=4';

export class MapCache {
    #model;
    #deps;               // { resolveCol, displayCutoff, lastView, pushPoints, pushSentPoints }
    #targetDots;
    #base = null;        // full-extent layer {cells: Map, cell, at, built: its size then}
    #detail = null;      // finer layer for the zoomed-in bbox {cells, cell, bbox}
    #key = null;         // identity of the last applied view (skip same-view re-query)
    #req = 0;            // monotonic token so only the latest concurrent refresh commits
    #detailLevel = null; // current LOD pyramid level of the detail layer (hysteresis state)
    #sentVer = -1;       // dataVer the outgoing-SNR layer was loaded for
    #sinceRead = null;   // packets ingested while the detail layer is read
    #pending = null;     // packets ingested before the base layer exists
    #pushTimer = null;   // coalesces cell upserts into one geometry push
    #rebuildBusy = false;// guards the dot-budget escape-valve rebuild
    #gen = 0;            // goes up when the layers are dropped: what is still being read for them is worth nothing
    #building = null;    // the base layer being read from disk (once for all who wait for it)
    #failed = false;     // something couldn't be read for the last view

    constructor(model, { targetDots = 2500, ...deps } = {}) {
        this.#model = model;
        this.#targetDots = targetDots;
        this.#deps = deps;
    }

    // Cell identity for RAM upserts. Shares the one LOD binning (maplod.cellKey)
    // with the disk-built layers (gridObs is fed maplod.cellIndices), so they
    // agree on which cell a point belongs to.
    #cellKey(cellMeters, rawId, lat, lon) {
        return MapLod.cellKey(cellMeters, rawId, lat, lon);
    }

    #cellsFrom(arr, cellMeters) {
        const m = new Map();
        for (const r of arr) m.set(this.#cellKey(cellMeters, r.rawId, r.lat, r.lon), r);
        return m;
    }

    #fold(layer, o) {
        const b = layer.bbox;
        if (b && (o.lat < b.minLat || o.lat > b.maxLat || o.lon < b.minLon || o.lon > b.maxLon)) return;
        const key = this.#cellKey(layer.cell, o.rawId, o.lat, o.lon);
        layer.cells.set(key, { ...o, count: (layer.cells.get(key)?.count ?? 0) + 1 });
    }

    // Fold one live observation into the RAM cell layers. The new point is by
    // definition the newest in its cell, so it always becomes the representative.
    upsert(o) {
        const base = this.#base;
        if (!base) {   // layers not built yet (startup race) — apply after build
            (this.#pending ??= []).length < 1000 && this.#pending.push(o);
            return;
        }
        this.#add(o);
        // Walking into new territory at the 5 m floor can blow the dot budget —
        // rebuild the base once with a properly sized cell when it does. With
        // many repeaters it may still be over the budget then (the cell is
        // chosen by the area alone), so not again before it has doubled: this
        // reads the whole capture.
        if (base.cells.size > Math.max(this.#targetDots * 3, 2 * base.built)
                && !this.#rebuildBusy && this.#model.ready) {
            this.#rebuildBusy = true;
            this.#base = null;
            const lv = this.#deps.lastView();
            this.refresh(lv?.bbox ?? null, lv?.mpp ?? null)
                .finally(() => { this.#rebuildBusy = false; });
            return;
        }
        this.schedulePush();
    }

    #add(o) {
        const base = this.#base;
        // First-ever point: seed the cell at the same rung a disk rebuild of a
        // tiny extent would pick — cellFor's 5 m floor snapped onto the 2·2ⁿ
        // ladder (= 4 m, level 1). A raw off-ladder 5 here silently broke the
        // "base nests with the detail levels" invariant (refresh() derives
        // baseLevel by rounding, so the gate compared against a 4 m level while
        // the real bin was 5 m) until a budget-overflow rebuild re-snapped it.
        if (!base.cell) base.cell = MapLod.cellMetersForLevel(MapLod.levelForCellMeters(5));
        this.#fold(base, o);
        if (this.#detail) this.#fold(this.#detail, o);
        this.#sinceRead?.push(o);
    }

    // Hand the merged cell layers to the map, coalesced so a packet burst costs
    // one geometry rebuild. Also purges cells that left a finite Display window
    // (exact — see header comment).
    schedulePush() {
        if (this.#pushTimer) return;
        this.#pushTimer = setTimeout(() => { this.#pushTimer = null; this.push(); }, 200);
    }

    push() {
        const base = this.#base;
        if (!base) return;
        const cutoff = this.#deps.displayCutoff();
        if (cutoff) {
            for (const [k, p] of base.cells) if (p.time < cutoff) base.cells.delete(k);
            const d = this.#detail;
            if (d) for (const [k, p] of d.cells) if (p.time < cutoff) d.cells.delete(k);
        }
        const d = this.#detail;
        let merged;
        if (d) {
            const inB = p => p.lat >= d.bbox.minLat && p.lat <= d.bbox.maxLat
                          && p.lon >= d.bbox.minLon && p.lon <= d.bbox.maxLon;
            merged = [...base.cells.values()].filter(p => !inB(p)).concat([...d.cells.values()]);
        } else {
            merged = [...base.cells.values()];
        }
        this.#deps.pushPoints(merged.map(r => ({
            lat: r.lat, lon: r.lon, snr: r.snr, rssi: r.rssi, time: r.time,
            rawId: r.rawId, col: this.#deps.resolveCol(r.rawId), count: r.count,
        })));
    }

    // Read the base layer from disk.
    async #buildBase(from, cellFor) {
        const gen = this.#gen;
        // The packets there are by now are on disk after the flush, so the scan
        // finds them. Those that come later are added at the end. (They may be on
        // disk by then as well, so the scan leaves them out.)
        const now = Date.now(), flushed = this.#pending?.length ?? 0;
        await this.#model.flush();
        const s = await this.#model.regionStats(from, Infinity, null);
        if (gen !== this.#gen) return;
        let base = { cells: new Map(), cell: 0, at: Date.now(), built: 0 };
        if (s.count) {
            // Snap the coarse full-extent cell onto the LOD ladder so the
            // base nests with the detail levels and stays stable.
            const cell = MapLod.cellMetersForLevel(
                MapLod.levelForCellMeters(cellFor(s.minLat, s.maxLat, s.minLon, s.maxLon)));
            const pts = await this.#model.gridObs(from, now, (lat, lon) => MapLod.cellIndices(cell, lat, lon), null);
            base = { cells: this.#cellsFrom(pts, cell), cell, at: Date.now(), built: pts.length };
        }
        // Packets from the future (the clock was ahead) belong to it as well.
        const later = [];
        await this.#model.eachObs(now + 1, Infinity, o => { if (o.lat != null && o.lon != null) later.push(o); });
        if (gen !== this.#gen) return;
        this.#base = base;
        this.#key = null;
        const since = (this.#pending ?? []).slice(flushed), id = o => o.time + '|' + o.rawId;
        this.#pending = null;
        const known = new Set(since.map(id));
        for (const o of [...later.filter(o => !known.has(id(o))), ...since])
            this.#add({ lat: o.lat, lon: o.lon, snr: o.snr, rssi: o.rssi, time: o.time, rawId: o.rawId });
    }

    async refresh(bbox = null, mpp = null) {
        if (!this.#model.ready) return;
        // This runs concurrently (import/fit refresh + user zoom/pan), and each
        // call is a slow chain of disk queries. Without a guard the SLOWER call
        // (a bigger region) finishes last and overwrites the newer call's finer
        // result — so after zooming you keep seeing the coarse "fit" grid until
        // some later event (app switch) fires a fresh, uncontested refresh.
        // Stamp each call; only the latest one commits its result.
        const myReq = ++this.#req, gen = this.#gen;
        this.#failed = false;
        // Same cutoff as every other view (follows the frozen chart clock); 0 = All.
        const from = this.#deps.displayCutoff() || -Infinity;
        const TARGET_DOTS = this.#targetDots;
        // sqrt(area / target) spreads ~TARGET_DOTS cells across the extent.
        const cellFor = (minLat, maxLat, minLon, maxLon) => {
            const midLat = (minLat + maxLat) / 2;
            const latM = Math.max(1, (maxLat - minLat) * 111320);
            const lonM = Math.max(1, (maxLon - minLon) * 111320 * Math.cos(midLat * Math.PI / 180));
            return Math.max(5, Math.sqrt((latM * lonM) / TARGET_DOTS));
        };
        try {
            // Outgoing (sent) SNR is low-volume and has no spatial index, so load
            // the whole window when (re)building; live ones arrive via the sent
            // tail in signal3d.
            const ver = this.#model.dataVer;
            if (this.#sentVer !== ver) {
                const sentPts = [];
                await this.#model.eachSent(from, Infinity, r => {
                    if (r.lat == null || r.lon == null) return;
                    sentPts.push({ lat: r.lat, lon: r.lon, snr: r.snr, time: r.time,
                                   rawId: r.rawId, col: this.#deps.resolveCol(r.rawId) });
                });
                if (gen !== this.#gen) return;   // (the refresh for the new window reads them again)
                this.#deps.pushSentPoints(sentPts);
                this.#sentVer = ver;
            }
            // Build the base layer only when absent (Display change drops it).
            // Freshness and expiry are handled in RAM — no periodic rescan.
            if (!this.#base)
                await (this.#building ??= this.#buildBase(from, cellFor).finally(() => { if (gen === this.#gen) this.#building = null; }));
            const base = this.#base;
            if (gen !== this.#gen || !base) return;
            const baseLevel = base.cell ? MapLod.levelForCellMeters(base.cell) : Infinity;
            // Detail layer for the current view, over a bbox padded so the
            // coarse/fine seam sits off-screen. Clustering here is DENSITY-driven,
            // not zoom-driven: we query the viewport at the finest (raw) level and
            // only coarsen if the dot count would blow the budget. So a sparse view
            // (e.g. a single A→B track of a few dozen points) shows every point and
            // stops re-clustering as you zoom — the pixel-based level only decides
            // *whether* a finer-than-base layer is worth building at all.
            const PAD = 0.5;
            let detailBbox = null;
            if (bbox && base.cells.size && mpp > 0) {
                const gateLvl = MapLod.pickDetailLevel(mpp, this.#detailLevel);
                this.#detailLevel = gateLvl;   // remember for hysteresis
                if (gateLvl < baseLevel) {     // zoomed in past the base → detail helps
                    const padLat = (bbox.maxLat - bbox.minLat) * PAD;
                    const padLon = (bbox.maxLon - bbox.minLon) * PAD;
                    detailBbox = { minLat: bbox.minLat - padLat, maxLat: bbox.maxLat + padLat,
                                   minLon: bbox.minLon - padLon, maxLon: bbox.maxLon + padLon };
                }
            }
            // Skip the disk re-query when the same region is already loaded. The
            // bbox is keyed at ~100 m, so small pans within a cell don't re-query;
            // the globally-aligned cells are identical across refreshes regardless.
            const key = detailBbox
                ? `${base.at}|det|`
                  + [detailBbox.minLat, detailBbox.maxLat, detailBbox.minLon, detailBbox.maxLon].map(v => Math.round(v * 1e3)).join(',')
                : `${base.at}|base`;
            if (key === this.#key) return;
            let detail = null;
            if (detailBbox) {
                this.#sinceRead = [];
                await this.#model.flush();   // fine grid must include the freshest packets
                // One fine (raw) query over the viewport; step up levels only while
                // the count exceeds the budget. Coarsening the raw cells is exact
                // (see MapLod.coarsenCells), so this equals querying that level.
                let lvl = 0, cell = MapLod.cellMetersForLevel(0);
                // (Each notch of a mouse wheel asks for a view of its own. Reading for
                // one that is left already would only hold up the newest.)
                let arr = await this.#model.gridObs(from, Infinity, (lat, lon) => MapLod.cellIndices(cell, lat, lon), detailBbox,
                    () => myReq !== this.#req);
                while (arr.length > this.#targetDots && lvl + 1 < baseLevel) {
                    lvl++; cell = MapLod.cellMetersForLevel(lvl);
                    arr = MapLod.coarsenCells(arr, cell);
                }
                detail = { cells: this.#cellsFrom(arr, cell), cell, bbox: detailBbox };
            }
            // A newer refresh superseded us while we queried — don't clobber its
            // (finer) result with this stale one.
            if (myReq !== this.#req || gen !== this.#gen) return;
            this.#detail = detail;
            // Those that have come meanwhile. (Some of them may have been read, too.)
            if (detail) for (const o of this.#sinceRead) {
                const had = detail.cells.get(this.#cellKey(detail.cell, o.rawId, o.lat, o.lon));
                if (!(had?.time >= o.time)) this.#fold(detail, o);
            }
            this.push();
            this.#key = key;
        } catch (e) {
            console.warn('Wide-map load failed:', e);
            if (myReq === this.#req) this.#failed = true;
        } finally {
            if (myReq === this.#req) this.#sinceRead = null;
        }
    }

    // To be called from time to time: if something couldn't be read for the view
    // shown now, try again. (Without the base layer, no new dot would appear.)
    async retry() {
        if (!this.#failed) return;
        const view = this.#deps.lastView();
        await this.refresh(view?.bbox ?? null, view?.mpp ?? null);
    }

    // Display window changed: the layers are for the old window — drop them so
    // the follow-up refresh rebuilds the base over the new extent.
    dropLayers() {
        this.#gen++;
        this.#building = null;
        this.#base = null;
        this.#detail = null;
        this.#key = null;
        this.#sentVer = -1;
    }

    clear() {
        this.#gen++;
        this.#building = null;
        this.#base = null;
        this.#detail = null;
        this.#key = null;
        this.#sentVer = -1;
        this.#detailLevel = null;
        this.#pending = null;
        clearTimeout(this.#pushTimer); this.#pushTimer = null;
    }
}
