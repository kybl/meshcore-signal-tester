// CaptureModel — the single owner of captured-packet storage. It encapsulates
// the three things app.js used to touch directly (and occasionally mixed up):
//
//   • the RECENT RAM WINDOW  — a Map of the newest packets (bounded by the
//     app's RAM budget), used for live rendering and the page-0 tail;
//   • the DISK STORE         — the full capture history (IndexedDB, async);
//   • the WRITE-THROUGH path — buffers + a debounced batched flush to disk.
//
// All three are #private, so a caller physically cannot grab the raw Map or the
// store and, say, derive an all-time answer from the recent window (the "Show
// all repeaters did nothing" class of bug). Every access goes through a method
// whose name states its scope:
//
//   recent*()                       — the RAM window ONLY, never full history
//   countHashes()/eachObs()/…       — the full on-disk history (async)
//   bufferObservation()/flush()     — the write-through path
//
// The store is injectable (constructor option) so the model is unit-testable in
// Node without IndexedDB — see test/capture-model.test.js.

import { PacketStore } from './packet-store.js?v=30';

export class CaptureModel {
    #recent = new Map();     // hash → packet aggregate (the RAM window)
    #store;                  // PacketStore (full history on disk)
    #obsBuf  = [];           // pending observation records
    #sentBuf = [];           // pending outgoing-SNR records
    #hashBuf = [];           // pending per-hash payload records
    #flushTimer = null;
    #flushMs;
    #writing = Promise.resolve();   // settles when no write is running any more
    #opened = false;         // disk store opened OK
    #lost  = false;          // …but the browser has closed it; it is being reopened
    #dead  = false;          // disk store failed to open — RAM-only session
    #failing = false;        // the last attempt to write to disk has failed
    #dataVer = 0;            // bumped whenever new records land on disk
    #epoch = 0;              // bumped by clearAll — a failed write from before must not come back

    // Called when the disk store hits the storage quota (forwarded from it).
    onQuotaExceeded = null;
    // Called with (deleted) when the disk store is back after the browser had
    // closed it; deleted = without the data it held (see saveAgain).
    onBack = null;
    // Supplies the totals object persisted to the 'totals' KV with each
    // scheduled flush (the resume prompt keys off the count in it).
    totalsProvider = null;

    constructor({ store = new PacketStore(), flushMs = 4000 } = {}) {
        this.#store = store;
        this.#flushMs = flushMs;
    }

    // Can the full history be read and written right now? Not before the disk
    // store is open, nor while the browser has closed it.
    get ready()   { return this.#opened && !this.#lost; }
    get opened()  { return this.#opened; }
    get dead()    { return this.#dead; }
    // Are there packets waiting in memory because they can't be written to disk?
    get stuck()   { return this.#failing && (!this.#lost || this.#waiting); }
    get #waiting() { return !!(this.#obsBuf.length || this.#sentBuf.length || this.#hashBuf.length); }
    get dataVer() { return this.#dataVer; }
    get lastError() { return this.#store.lastError; }

    // Open the disk store. On failure the model goes dead: buffers are dropped
    // and all write-through becomes a no-op (nothing would ever drain them),
    // while the recent window keeps working so the session stays usable in RAM.
    async open(dbName) {
        const ok = await this.#store.open(dbName);
        if (!ok) {
            this.#dead = true;
            this.#obsBuf = []; this.#sentBuf = []; this.#hashBuf = [];
            return false;
        }
        this.#opened = true;
        this.#store.onQuotaExceeded = () => this.onQuotaExceeded?.();
        this.#store.onLost = () => { this.#lost = this.#failing = true; };
        this.#store.onBack = deleted => {
            this.#lost = false;
            this.onBack?.(deleted);
            this.#failing = this.#waiting;
        };
        return true;
    }

    // See PacketStore.startNewLog.
    startNewLog() { return this.#store.startNewLog(); }

    // ---- recent RAM window --------------------------------------------------
    // Explicitly windowed: these see only the newest packets, NEVER the full
    // capture. All-time questions belong to the disk methods below (or to the
    // app's maintained union model — repeaterColumns / allRepeaters).

    recentGet(hash)    { return this.#recent.get(hash); }
    recentHas(hash)    { return this.#recent.has(hash); }
    recentSet(hash, d) { this.#recent.set(hash, d); }
    recentDelete(hash) { return this.#recent.delete(hash); }
    get recentSize()   { return this.#recent.size; }
    recentValues()     { return this.#recent.values(); }
    recentEntries()    { return this.#recent.entries(); }
    recentClear()      { this.#recent.clear(); }

    // ---- write-through ------------------------------------------------------

    // Buffer one observation (and, for a new hash, its path-invariant payload)
    // and schedule the debounced batched flush.
    bufferObservation(obsRec, hashRec = null) {
        if (this.#dead) return;
        this.#obsBuf.push(obsRec);
        if (hashRec) this.#hashBuf.push(hashRec);
        this.#scheduleFlush();
    }

    bufferSent(sentRec) {
        if (this.#dead) return;
        this.#sentBuf.push(sentRec);
        this.#scheduleFlush();
    }

    #scheduleFlush() {
        if (this.#flushTimer || this.#dead) return;
        this.#flushTimer = setTimeout(() => {
            this.#flushTimer = null;
            if (!this.ready) {
                // DB not open yet (startup), or closed by the browser: keep
                // buffering and retry. If the open failed, open() set #dead and
                // cleared the buffers.
                if (!this.#dead && this.#waiting) this.#scheduleFlush();
                return;
            }
            this.#writeBuffers();
        }, this.#flushMs);
    }

    // Runs fn once no write is running any more, and before the next one.
    #inTurn(fn) {
        const run = this.#writing.then(fn);
        this.#writing = run.catch(() => {});
        return run;
    }

    // Write everything buffered.
    #writeBuffers() {
        return this.#inTurn(async () => {
            // After a failure little by little: a lot may be waiting, and all of
            // it would most likely fail again, every few seconds.
            const max = this.#failing ? CaptureModel.#CAUTIOUS : Infinity;
            while (this.ready && this.#waiting && await this.#write(max));
            if (this.#waiting) this.#scheduleFlush();
        });
    }

    // Write the first `max` records of each buffer. True if that has worked.
    static #CAUTIOUS = 500;
    async #write(max) {
        const { hashes, obs, sent, epoch } = this.#takeBuffers(max);
        const totals = this.totalsProvider?.();
        const [hashesOk, obsWritten, sentOk] = await Promise.all([
            !hashes.length || this.#store.putHashesMerge(hashes),   // before obs: readers join obs → hashes
            !obs.length    || this.#store.putObs(obs),
            !sent.length   || this.#store.putSent(sent),
            totals && this.#store.setKV('totals', totals),
        ]);
        const failed = {
            hashes: hashesOk === false ? hashes : [],
            obs:    Array.isArray(obsWritten) && !obsWritten.length ? obs : [],
            sent:   sentOk === false ? sent : [],
        };
        this.#failing = this.#putBack(failed, epoch) || this.#lost;
        return !this.#failing;
    }

    #takeBuffers(max = Infinity) {
        if (this.#flushTimer) { clearTimeout(this.#flushTimer); this.#flushTimer = null; }
        if (this.#waiting) this.#dataVer++;
        return { hashes: this.#hashBuf.splice(0, max), obs: this.#obsBuf.splice(0, max), sent: this.#sentBuf.splice(0, max),
            epoch: this.#epoch };
    }

    // What couldn't be written (disk full, storage quota) goes back into its
    // buffer for the next flush instead of being lost. Only so much of it,
    // though: a store that never takes it must not use up the memory. True if
    // there was anything.
    static #MAX_WAITING = 200_000;
    #putBack({ hashes, obs, sent }, epoch) {
        if (epoch !== this.#epoch || !(hashes.length || obs.length || sent.length)) return false;
        const back = (recs, buf) => recs.concat(buf).slice(-CaptureModel.#MAX_WAITING);
        this.#hashBuf = back(hashes, this.#hashBuf);
        this.#obsBuf  = back(obs, this.#obsBuf);
        this.#sentBuf = back(sent, this.#sentBuf);
        this.#scheduleFlush();
        return true;
    }

    // Write everything buffered NOW, without awaiting — for the page being
    // hidden or unloaded (pagehide / visibilitychange→hidden). The buffers
    // otherwise sit for up to flushMs (longer under background timer
    // throttling), and an OS kill of the backgrounded WebView lost them. Should
    // it fail, it is left to the next flush, if the page lives to see it.
    persistNow() {
        if (!this.ready || !this.#waiting) return;
        const { epoch, ...batch } = this.#takeBuffers();
        const done = this.#store.putNow({ ...batch, totals: this.totalsProvider?.() })
            .then(ok => {
                if (!ok) this.#putBack(batch, epoch);
                else if (!this.#waiting) this.#failing = this.#lost;
            });
        this.#writing = Promise.all([this.#writing, done]);
    }

    // Flush buffered writes to disk immediately (so a following query sees the
    // newest packets). Used before export and before each live wide-view refresh.
    async flush() {
        if (this.ready) await this.#writeBuffers();
    }

    // Copies of the records that are still only in memory (while no write is
    // running). After a flush() these are the ones that can't be written.
    unwritten() {
        return this.#inTurn(() => ({ hashes: [...this.#hashBuf], obs: [...this.#obsBuf], sent: [...this.#sentBuf] }));
    }

    // The disk store came back empty (onBack): have what memory still holds
    // written again. Of the packets that is the recent window, with one
    // observation per packet and repeater; `sent` are the outgoing-SNR records
    // the host still has. Returns the number of observations.
    saveAgain(sent) {
        const key = r => `${r.hash}|${r.rawId}|${r.time}`;
        const sentKey = CaptureModel.sentKey;
        const waiting = new Set(this.#obsBuf.map(key)), sentWaiting = new Set(this.#sentBuf.map(sentKey));
        for (const [hash, d] of this.#recent) {
            this.#hashBuf.push({ hash, firstSeen: d.firstSeen, type: d.type ?? null, meta: d.meta ?? null });
            for (const r of d.repeaters.values()) {
                const obs = { time: r.time, hash, rawId: r.rawId, rawHex: r.rawHex ?? null,
                    snr: r.snr ?? null, rssi: r.rssi ?? null, lat: r.lat ?? null, lon: r.lon ?? null,
                    ...(r.remoteSnr != null ? { remoteSnr: r.remoteSnr } : {}) };
                if (!waiting.has(key(obs))) this.#obsBuf.push(obs);
            }
        }
        for (const r of sent) if (!sentWaiting.has(sentKey(r))) this.#sentBuf.push(r);
        return this.#obsBuf.length;
    }

    // Tells one outgoing-SNR reading from another. Not by the id: the host
    // keeps them under the repeater's column, which may have a longer one.
    static sentKey = r => `${r.label}|${r.time}`;

    // ---- full on-disk history (async) ---------------------------------------
    // Thin, intent-preserving delegates. They exist (rather than exposing the
    // store) so the store can stay #private and the call sites read as "the
    // model's full history", never "some other cache I could shortcut".

    countHashes(fromTime)               { return this.#store.countHashes(fromTime); }
    pageHashes(offset, limit, fromTime) { return this.#store.pageHashes(offset, limit, fromTime); }
    getHash(hash)                       { return this.#store.getHash(hash); }
    getHashes(hashes)                   { return this.#store.getHashes(hashes); }
    obsForHash(hash)                    { return this.#store.obsForHash(hash); }
    eachHash(fromTime, cb)              { return this.#store.eachHash(fromTime, cb); }
    eachObs(fromTime, toTime, cb)       { return this.#store.eachObs(fromTime, toTime, cb); }
    eachSent(fromTime, toTime, cb)      { return this.#store.eachSent(fromTime, toTime, cb); }
    gridObs(fromTime, toTime, cellFn, bbox = null, givenUp = null) { return this.#store.gridObs(fromTime, toTime, cellFn, bbox, givenUp); }
    bucketObs(fromTime, toTime, buckets){ return this.#store.bucketObs(fromTime, toTime, buckets); }
    regionStats(fromTime, toTime, bbox = null) { return this.#store.regionStats(fromTime, toTime, bbox); }
    obsSpan(fromTime, toTime)           { return this.#store._obsSpan(fromTime, toTime); }
    pruneOlderThan(cutoff, goOn)        { return this.#store.pruneOlderThan(cutoff, goOn); }
    setKV(k, v)                         { return this.#store.setKV(k, v); }
    getKV(k)                            { return this.#store.getKV(k); }

    // Wipe everything this model owns: the recent window, the write buffers,
    // and the on-disk history.
    clearAll() {
        this.#epoch++;
        this.#recent.clear();
        this.#takeBuffers();
        this.#failing = this.#lost;
        return this.#store.clearAll?.();
    }
}
