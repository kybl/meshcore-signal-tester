// MeshCore Signal Tester Application
import { MeshCoreDecoder, Utils } from './vendor/meshcore-decoder.js?v=6';
import { Signal3DMap } from './signal3d.js?v=172';
import { CaptureModel } from './capture-model.js?v=13';
import { PacketStore } from './packet-store.js?v=30';
import { TableCache } from './table-cache.js?v=8';
import { ChartCache } from './chart-cache.js?v=4';
import { MapCache } from './map-cache.js?v=7';
import { TimeWindows, formatWhen, formatWhenMs } from './time-windows.js?v=5';
import { ContactsDirectory } from './contacts-directory.js?v=4';
import { SelectionModel } from './selection-model.js?v=2';
import { ColumnModel } from './column-model.js?v=5';
import { ConnectionState, ReconnectController } from './connection-state.js?v=7';
import { DevicePosition, GPS_COMMAND, gpsReplyText, gpsNote, isGpsStale } from './device-position.js?v=3';
import { RADIO_QUESTION, radiosIn } from './radio-finder.js?v=1';
import { matchRadioPreset, formatRadioConfig, parseApiPresets, setActivePresets, PRESETS_CONFIG_URL } from './radio-presets.js?v=3';
import { buildCsv, parseCsv, receptionKey, savedHashes } from './csv.js?v=9';
import { Store } from './storage.js?v=1';
import * as ColumnKey from './column-key.js?v=4';
import { extractFrames } from './frame.js?v=2';
import * as ChartZoom from './chart-zoom.js?v=1';

// Released app version, shown in the header. Distinct from the per-asset ?v=
// cache busters, which change on every edit.
//
// RELEASE VERSION LIVES IN SEVERAL PLACES — keep them in sync when bumping:
//   1. here (APP_VERSION)                                        — the web version string
//   2. android/app/build.gradle  → versionName fallback         — must match APP_VERSION
//   3. android/app/build.gradle  → versionCode fallback         — separate monotonic integer
//   4. CHANGELOG.md                                             — new dated "## [x.y.z]" entry
//   5. fastlane/metadata/android/en-US/changelogs/<versionCode>.txt — new file named by versionCode
// (The F-Droid recipe in fdroiddata auto-updates from the git tag — no manual edit there.)
// Decode GroupText messages on the public ("Public") channel out of the box.
// Custom channel keys can be added the same way: MeshCoreDecoder.addChannelKey(hexKey).
MeshCoreDecoder.addChannelKey(MeshCoreDecoder.PUBLIC_CHANNEL_KEY);

// Between releases this carries a "-dev" suffix (the version being worked
// towards), shown highlighted in the header so a test build is never mistaken
// for a release; the release commit drops the suffix.
const APP_VERSION = '1.3.5-dev';

// A page that has died in the Android app is replaced and goes on by itself, but
// not if that happens more often than this within ten minutes.
const MAX_PAGE_DEATHS = 3;

// Every session (tab) has its own database, named by this and the session's id.
const DB_PREFIX = 'meshcore-capture-';

const packets = n => `${n} packet${n === 1 ? '' : 's'}`;

// Contact-sync resilience. The companion streams its whole contact list as a
// burst of frames after one CMD_GET_CONTACTS; over BLE that burst can overflow
// the device's notification queue and drop the tail, so the stream stalls
// partway and END_OF_CONTACTS never arrives. If no contact frame lands for this
// long mid-fetch we re-request and merge (contacts upsert by key), up to a cap.
const CONTACTS_STALL_MS = 4000;
const CONTACTS_MAX_RETRIES = 8;

// Nordic UART Service (NUS) — a de-facto industry standard from Nordic
// Semiconductor for tunnelling a serial-port-style byte stream over BLE.
// Bluetooth SIG defines no official "serial port" service, so MeshCore (and
// Meshtastic, and most BLE IoT/mesh gear) use these fixed UUIDs. RX/TX are
// named from the device's perspective:
//   NUS_RX  — we WRITE to it; bytes flow into the device
//   NUS_TX  — we get NOTIFICATIONS from it; bytes flow out of the device
const NUS_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const NUS_RX      = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
const NUS_TX      = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

// Which Bluetooth devices the picker offers. The name alone isn't enough:
// firmware v1.19.0 added "set ble.name", after which a radio no longer calls
// itself "MeshCore-…". Every MeshCore radio advertises the service, though.
const BLE_FILTERS = [
    { namePrefix: 'Meshtastic' },
    { namePrefix: 'MeshCore' },
    { services: [NUS_SERVICE] },
];
const BLE_OPTIONAL_SERVICES = [NUS_SERVICE, '0000180f-0000-1000-8000-00805f9b34fb'];

// How long to wait for a newly connected radio to answer before we ask again
// and, the first time, look for the reason (see _connectToDeviceInner). Normally
// it answers within a fraction of a second, but it can be busy writing to its
// flash for 2–3 s — the worst moment to renew the subscription.
const BLE_SILENCE_MS = 5000;

// Frames from a companion that carry a received packet (see _handlePacketFrame):
// 0x88 RX log, 0x89 trace data, 0x8e control data.
const PACKET_PUSHES = new Set([0x88, 0x89, 0x8e]);

// RSSI (dBm) from the one signed byte a radio sends. No packet arrives with more
// than 0 dBm: a value that looks like it is one below -128, which an SX1276 gives
// at the edge of its range.
const rssiOf = byte => byte && byte - 256;

// Inner padding (px) of the SVG signal charts: left (y-axis labels), right,
// top, bottom (x-axis labels). Shared by render, click hit-testing and tooltip.
const CHART_PAD = { l: 36, r: 8, t: 6, b: 24 };

class MeshCoreApp {
    constructor() {
        this.device = null;
        this.bleRxCharacteristic = null;
        this._bleAttempt = null;           // token of the newest BLE connection attempt — see connectToDevice
        this._bleSubscribers = new Map();  // device id → Set of the characteristic objects that may have its subscription — see _bleListen
        this._bleUnlisten = null;
        this._bleHelloDone = null;         // called with true when the radio answers our greeting, false when the connection ends — see _bleHello
        this._bleAck = false;              // send to this radio with acknowledgement (write *with* response) — see _connectToDeviceInner
        this._bleWriteChain = null;        // the writes of this connection, one after another — see _bleWrite
        // The connection LIFECYCLE — transport kind ('ble'/'serial'), companion/
        // repeater mode, established/intentional/surprise bookkeeping — lives in
        // ConnectionState, and the auto-reconnect try/backoff/give-up cycle in
        // ReconnectController (both connection-state.js). The transport HANDLES
        // (device, serialPort, reader, characteristics) stay on this object,
        // next to the platform code that owns them.
        this.conn = new ConnectionState();
        this.reconnect = new ReconnectController({
            attempt:        () => this.quickConnect(this._lastConnectedId, { auto: true }),
            // Back = a FINALISED connection, not merely a handle: connectToDevice
            // sets this.device before gatt.connect() even starts, so a hung
            // attempt used to look like a success at the timeout and end the
            // cycle for good (status stuck on "Connecting…", no more retries).
            isBack:         () => this.conn.established,
            onAttemptTimeout: () => this._abortHungAttempt(),
            attemptProgressing: () => this._attemptProgressing(),
            onAttemptStart: () => this.updateStatus(this._usbAccessNeeded ? 'Waiting for USB access…' : 'Reconnecting…', 'connecting'),
            // Native Android app only: a foreground service keeps the process
            // alive, so a long background BT throttle (Honor/iAware, Doze) can
            // recover on its own — keep retrying instead of giving up. (A total
            // process kill still stops everything; that's a phone-settings
            // fight, not something reconnect logic can win.)
            keepGoing:      () => !!window.__MESHCORE_NATIVE__,
            onGiveUp:       () => this._giveUpReconnect(),
        });
        this._serialBtnKind = 'serial';    // which connect button acts as Cancel/Disconnect: 'serial' (USB) or 'wifi'
        this.serialPort = null;
        this.serialReader = null;
        this._serialReadBuffer = new Uint8Array(0);
        this._serialClosing = false;
        this._onSerialDisconnect = null;
        this._serialTextBuffer = '';
        this._textDecoder = new TextDecoder();
        this._sawCompanionFrame = false;   // set when a companion frame is seen during detection
        this._sawRepeaterReply = false;    // set when the text CLI answers during detection
        this._sawRepeaterRaw = false;      // set if the repeater emits RAW packet dumps (logging build)
        this._repeaterStockNoticed = false;
        this._neighborSeen = new Map();    // neighbour id → last ingested heard-epoch (dedup)
        this._neighborPollTimer = null;
        this._logPollTimer = null;
        this._pendingRaw = [];             // decoded RAW dumps awaiting their summary line (logging build)
        this._logRead = [];                // lines read that may still be in the repeater's packet log,
        this._logAt = 0;                   // and how many of them have come again (see _isReadAgain)
        this._showDeviceMarker = false;    // is the 3D-map device marker enabled
        // Where packets get their map position from: 'phone' = this device's
        // own GPS (needs the location permission), 'device' = the position the
        // connected MeshCore radio reports (no phone permission needed) — for
        // when the radio moves separately (car roof, dog collar) or the
        // measuring machine has no GPS. See _myLocation / _setupMapSettings.
        this._locSource = Store.get('locSource', 'phone');
        this._deviceRefreshTimer = null;   // periodic SELF_INFO re-request while the device marker is shown or device-sourced geotagging is on
        // Keeps the position a companion reports current, and knows how old
        // its GPS fix is — see device-position.js.
        this.devicePos = new DevicePosition({
            now:          () => Date.now(),
            // Never while contacts are being fetched, by us or by another program
            // connected to the same radio: re-issuing APP_START mid-stream
            // disrupts the companion's contact dump and stalls it.
            // Nor while still connecting: that asks for what it needs itself.
            canAsk:       () => this.conn.mode === 'companion' && this.conn.established && this._canSend()
                                && !this._contactsFetchActive && !this._contactsReceiving && !this._toolBusy,
            wantsGps:     () => this._locSource === 'device' && this._companionCli(),
            sendPosition: () => { this.sendAppStart().catch(() => {}); },
            sendGps:      () => { this._sendFrame(this._cliFrame(GPS_COMMAND)).catch(() => {}); },
            deliver:      (frame, at) => this._handlePacketFrame(frame, at),
        });
        this._devQueries = 0;              // CMD_DEVICE_QUERY sent on this connection, and when — see _onCompanionReady
        this._devQueryAt = 0;
        this._rxGainRead = false;          // the RX gain states have been asked for on this connection
        this._gpsKnown = null;             // called when the radio has told about its GPS, or can't — see _checkGpsFirst
        this._pendingPosFields = [];       // repeater get lat/lon replies awaited, in order
        this._posQueryTimer = null;
        this._radioConfig = null;          // connected device's radio settings (freqKhz/bwKhz/sf/cr) — see _setRadioConfig
        this._noisePollTimer = null;       // 10 s GET_STATS RADIO poll — feeds the measured noise-floor chart line
        this._noiseSamples = [];           // { t, nf } — device-measured noise floor (dBm), RAM-only
        this._deviceNodeName = null;       // the device's own configured node name — see _setDeviceNodeName
        this._connBaseName = '';           // transport-derived label ("USB 1A86:7523", GAP name) shown until the node name is known
        this._pendingNameQuery = false;    // a repeater 'get name' reply is awaited
        // Packet storage lives in this.model (CaptureModel, created below): the
        // recent RAM window (model.recent*), the full on-disk history (async
        // model methods) and the write-through buffers are all PRIVATE inside
        // it. All-time questions come from the maintained union model here —
        // columns.list / columns.stats() / model.countHashes() — never from the
        // recent window (that was the "Show all repeaters" class of bug).
        this.totalRxCount = 0;
        // The Display/Auto-remove windows, the RAM render budget and the frozen
        // chart clock live in TimeWindows (one owner for cutoff/RAM-window math).
        this.windows = new TimeWindows();
        this.cleanupInterval = null;
        this._connectionMonitor = null;
        this._monitorDelay = null;
        this.audioCtx = null;
        this.wakeLock = null;
        this.repeaterSortKey = 'lastSeen';
        this.repeaterSortDir = -1;
        this.hashCounter = 0;
        this.chartPoints = [];
        this._recentCountCache = null;   // memoized per-column 5-min counts (sort key #1); refreshed ~1×/s
        this._recentCountAt = 0;
        this._sentSnrHistory = []; // { time, snr, col, label }
        this._ramSince = -Infinity; // from when on memory holds every packet
        this._dscSeq = 0;
        // The synced contact list (entries, prefix lookups, persistence and the
        // incremental-sync marker) lives in ContactsDirectory — created below,
        // next to the other models (it persists through this.model).
        this._contactsReceiving = false;
        this._contactsRetries = 0;
        this._contactsLastStallSize = -1;
        this._contactsFetchedKeys = new Set();   // keys received during the current fetch
        this._contactsFetchActive = false;       // a GET_CONTACTS dump is in progress
        this._selShowMore = false;
        this._filterShowMore = false;
        this._mapPins = new Set(); // pubKeyFullHex of contacts pinned to 3D map
        this._noticeHtml = {};     // what the notices contain (see _updateCornerNotices)
        this._useAbbreviatedTypes = false;
        this._tooltipPinned = false;
        this._snrShowIncoming = true;
        this._snrShowOutgoing = true;
        this._rxTimestamps = [];
        this._msgFilter = '';
        this._collecting = false;
        this._keepScreenOn = Store.bool('keepScreenOn', true);
        this._unsavedRxCount = 0; // packets received since last CSV export
        this._lastDataTime = 0;          // newest observation time seen (live or restored); used to freeze the chart at the last point when not collecting
        this._chartZoom = null;          // {tMin,tMax} X-axis zoom window (null = auto/live)
        this._chartFollowLive = false;   // zoom window pinned to the live (right) edge → tracks now while measuring
        this._lastChartWindow = null;    // [tMin,tMax] the charts were last drawn with
        this._chartFullWindow = null;    // [tMin,tMax] un-zoomed extent (for clamping)

        // --- Durable storage (IndexedDB) ---------------------------------
        // The full session history lives on disk; RAM holds only a bounded
        // recent window for rendering. This keeps "Auto-remove: Never" from
        // growing the heap until the WebView renderer is OOM-killed, and lets
        // captured data survive a renderer crash / app restart (it is replayed
        // back from disk on startup). The model OWNS all packet storage — the
        // recent RAM window, the on-disk history, and the write-through buffers
        // are private inside it; everything here goes through its named methods.
        this.model = new CaptureModel();
        this.model.totalsProvider = () => ({ totalRxCount: this.totalRxCount });
        this.MAX_RAW_VIEW    = 40000;            // above this a window renders downsampled
        this.DOWNSAMPLE_BUCKETS = 1500;          // time-bucket count for wide-window charts
        // The 2D charts' time-bucket cache (base + zoom layers, render array,
        // disk sent layer) lives in ChartCache — its state is private there;
        // app-level concerns are injected. Created after the fields it closes
        // over are initialised (see below, next to TableCache).
        this._lastMapView     = null;            // {bbox, mpp} of the current map zoom, for live refresh
        // The Received Packets disk-page cache (page snapshot, pager counts, the
        // narrow index, and the snapshot∪recent union reads) lives in TableCache
        // — its state is private there; app-level concerns are injected.
        // The repeater selection + filter (the two competing narrowings, their
        // precedence and the filter-matching semantics) live in SelectionModel.
        this.selection = new SelectionModel({ displayId: id => this.displayId(id), columns: () => this.columns });
        this._filterApplied = '';   // what the filter stood for when the views were drawn with it
        this._filterMoved = false;  // it has stood for something else since, if only for a moment
        // The stateful column system (ordered list, per-column session stats,
        // colour seeds, and the add/rename/split lifecycle) lives in ColumnModel;
        // view-side retagging happens in the two hooks below.
        this.columns = new ColumnModel({
            displayId: id => this.displayId(id),
            onAdd:     () => this._markersChanged(),
            onRename:  (oldKey, newKey) => this._onColumnRename(oldKey, newKey),
            onSplit:   (existingCol, collisionKey, prec) => this._onColumnSplit(existingCol, collisionKey, prec),
        });
        this.table = new TableCache(this.model, {
            pageSize: 100,
            resolveCol:    id => this._resolveColReadonly(id),
            narrowFn:      () => this.selection.narrowFn(),
            narrowKey:     () => this.selection.narrowKey(),
            displayCutoff: () => this.windows.displayCutoff(),
            deletedBefore: () => isFinite(this.windows.retentionMs) ? Date.now() - this.windows.retentionMs : 0,   // (see cleanup)
            // The message filter narrows pages disk-wide, like the repeater
            // filter: TableCache builds an index of matching hashes and pages
            // over it. Matching semantics live in ONE place, _rowMatchesFilter,
            // shared by the live tail, the render pass and the disk index.
            msgFilter:     () => this._msgFilter.toLowerCase().trim(),
            rowMatches:    (row, filter) => this._rowMatchesFilter(row, filter),
        });
        this.charts = new ChartCache(this.model, {
            bucketCount:     this.DOWNSAMPLE_BUCKETS,
            resolveCol:      id => this._resolveColReadonly(id),
            idPrecision:     id => this.idPrecision(id),
            displayCutoff:   () => this.windows.displayCutoff(),
            displayLifetime: () => this.windows.displayMs,
            frozenAt:        () => this.windows.frozenAt,
            zoomWindow:      () => this._chartZoom,
            seedColumn:      rawId => {
                this._seeding = true;
                try { this.columns.resolve(rawId); } finally { this._seeding = false; }
            },
            onDerived:       () => this._scheduleChartRender(),
            // (The map may have taken its labels before the columns were seeded, and
            // Seen Repeaters has the numbers of the base.)
            afterBaseBuild:  () => {
                if (this._pruneDue) this._rebuildAfterPrune(); else this._restoreRepStatsFromBase();
                if (this._replayed) this._scheduleLiveRender();
                this.mapCache.schedulePush();
            },
        });
        // The 3D map's spatial cell cache (base + detail layers, live upserts,
        // the density-driven LOD refresh) lives in MapCache.
        this.mapCache = new MapCache(this.model, {
            targetDots:      2500,   // dot budget for the map grid layers
            resolveCol:      id => this._resolveColReadonly(id),
            displayCutoff:   () => this.windows.displayCutoff(),
            lastView:        () => this._lastMapView,
            pushPoints:      pts => this.signalMap?.setHistoricalPoints?.(pts),
            pushSentPoints:  pts => this.signalMap?.setHistoricalSentPoints?.(pts),
        });
        this.contacts = new ContactsDirectory({
            ready:          () => this.model.ready,
            persist:        payload => this.model.setKV('contacts', payload),
            onCountChanged: () => { this._updateContactsCount(); this._markersChanged(); },
        });

        this.initUI();
        this.startCleanupTimer();
        // In the Android app: how often the page has died of late (this one is
        // the replacement), 0 at a normal start. Strip it from the URL, so that
        // a later *manual* reload is a normal start, too.
        const deaths = Number(new URLSearchParams(location.search).get('recover'));
        if (deaths) try { history.replaceState(null, '', location.pathname + location.hash); } catch (_) {}
        else this._forgetCapture();
        this._recovering = deaths > 0 && deaths <= MAX_PAGE_DEATHS;
        if (deaths > MAX_PAGE_DEATHS) this._resumeCapture(true);
        this._initStore().finally(() => { if (this._recovering) this._resumeCapture(); });
        this._renderSavedDevices();
        this._renderRepTable();
        this._renderMsgTable();
        // Render empty chart axes immediately so the section is visible from page load
        requestAnimationFrame(() => this._scheduleChartRender());
    }

    _updatePauseBtn() {
        const btn = document.getElementById('pauseBtn');
        if (!btn) return;
        const connected = !!this.device;
        btn.disabled = !connected;
        const before = this.windows.displayCutoff();
        if (this._collecting) {
            btn.textContent = '⏹ Stop';
            btn.classList.add('collecting');
            this.windows.frozenAt = null;
        } else {
            btn.textContent = '▶ Resume';
            btn.classList.remove('collecting');
            // Not collecting → freeze the chart at the last point (so it sits at
            // the right edge with breathing room), not at the wall clock, which
            // could leave a gap if the last packet arrived a while ago.
            if (!this.windows.frozenAt) {
                this.windows.frozenAt = (this._lastDataTime || Date.now()) + 1000;
                this._scheduleChartRender();   // (the right edge goes back to there)
                // A zoom that has moved on with the time goes back there, too, and
                // so does one that would show nothing.
                const z = this._chartZoom, late = z && (this._chartFollowLive || z.tMin >= this.windows.frozenAt) ? z.tMax - this.windows.frozenAt : 0;
                if (late > 0) {
                    this._chartZoom = { tMin: z.tMin - late, tMax: z.tMax - late };
                    this._scheduleChartCacheRefresh();
                }
            }
        }
        // The window may begin earlier now than a moment ago: at Stop after a long
        // silence, at Resume if it had stopped at a packet from the future. The
        // views have let go of what lies in between, so read it again.
        const back = before - this.windows.displayCutoff();
        if (back > 1000 && back > (Date.now() - before) / 20) this._refreshWideView(false, true);
        // While connected, the frame is green when collecting and yellow when
        // paused (Stopped). When disconnected, leave the frame colour alone —
        // updateStatus() owns it then.
        if (connected) {
            this.statusEl.classList.remove('disconnected', 'connecting');
            this.statusEl.classList.toggle('connected', this._collecting);
            this.statusEl.classList.toggle('paused', !this._collecting);
        }
        this._syncWakeLock();
        // Keep the Android notification in step with the pause state.
        this._refreshNativeStatus();
    }

    _syncWakeLock() {
        if (this._collecting && this._keepScreenOn) this.acquireWakeLock();
        else this.releaseWakeLock();
    }

    // Single source of truth for the empty-state overlay: shown only when there
    // is no data to display — neither live (RAM) nor restored/imported (on disk).
    // The <p> text itself is set elsewhere (connect handlers) to reflect status.
    _updateEmptyState() {
        if (!this.emptyState) return;
        const hasData = this.model.recentSize > 0 || this.table.hashCount > 0;
        this.emptyState.classList.toggle('hidden', hasData);
    }

    initUI() {
        this._setupChartArea();
        this._setupCollapsibleSections();
        this._setupConnectionUi();
        this._setupTableInteractions();
        this._setupControls();
        this._setupFiltersAndNotices();
        this._initHelpSystem();
        this._loadCachedPresets();     // cache only — network happens on a preset miss
        this._initWifiModal();
        this._initSignalMap();
        this._initDebug();
        this._setupRepeaterConsole();
        this._setupRadioTools();
    }

    _setupChartArea() {
        this.connectBtn = document.getElementById('connectBtn');
        this.statusEl = document.getElementById('status');
        this.statusTextEl = document.getElementById('statusText');
        this.connectedNameEl = document.getElementById('connectedDeviceName');
        this.batteryEl = document.getElementById('batteryStatus');
        this.rssiChartWrap = document.getElementById('rssiChartWrap');
        this.rssiChartSvg  = document.getElementById('rssiChart');
        this.snrChartWrap  = document.getElementById('snrChartWrap');
        this.snrChartSvg   = document.getElementById('snrChart');
        if (typeof ResizeObserver !== 'undefined') {
            const obs = new ResizeObserver(() => this._scheduleChartRender());
            document.querySelectorAll('.chart-svg-wrap').forEach(el => obs.observe(el));
        }

        // Custom resize handles — large touch target below each chart
        document.querySelectorAll('.chart-svg-wrap').forEach(wrap => {
            const footer = wrap.nextElementSibling?.classList.contains('chart-footer')
                ? wrap.nextElementSibling : null;
            this._attachResizeHandle(wrap, 'chart-resize-handle', 80, footer);
        });
        this._shownDay = new Date().toDateString();
        setInterval(() => { if (!document.hidden) this._tick(); }, 2000);
    }

    // Move everything that depends on the current time, every 2 s.
    _tick() {
        if (!this.windows.frozenAt) { this._advanceLiveZoom(); if (this._axisMoved()) this._scheduleChartRender(); }
        // The first tick of a new day: the times shown so far are yesterday's
        // now and need their date (see formatWhen).
        const today = new Date().toDateString();
        let changed = today !== this._shownDay;
        this._shownDay = today;
        const cutoff = this.windows.displayCutoff();
        if (cutoff) {
            this.signalMap?.setDisplayCutoff?.(cutoff);
            // Re-render the tables only when the moving cutoff actually
            // drops something — rebuilding them every 2 s cleared any text
            // the user had selected and cost a full table build each tick.
            // Count + oldest visible: a row ageing out while a new one
            // arrives leaves the count equal but moves the oldest.
            let rows = 0, reps = 0, oldest = Infinity;
            for (const d of this.model.recentValues()) {
                if (d.lastSeen >= cutoff) { rows++; if (d.firstSeen < oldest) oldest = d.firstSeen; }
            }
            for (const [, d] of this.columns.statsEntries()) if (d.lastSeen >= cutoff) reps++;
            const sig = rows + '|' + reps + '|' + oldest + '|' + (cutoff > oldest ? 1 : 0);
            if (sig !== this._displayTickSig) {
                this._displayTickSig = sig;
                changed = true;
            }
        }
        if (changed) this._redrawTables();
        this._updateStats();
        this._updateLocSourceWarning();
    }

    // Has the time axis moved by half a pixel since the charts were drawn? Over a
    // day that takes a minute, and drawing so many points is slow on a phone.
    _axisMoved() {
        const w = this._lastChartWindow, px = this.rssiChartSvg?.clientWidth || 600;
        return !w || Math.abs(Date.now() - w.tMax) >= (w.tMax - w.tMin) / px / 2;
    }

    // True while the page is hidden (screen off, another app or tab in front):
    // there is nobody to draw the tables for. A capture may go on like that for
    // hours, and building them is most of the work a packet makes. Drawn again
    // on the return, by _drawAgain().
    _skipDrawing() {
        if (document.hidden) this._drawingDue = true;
        return document.hidden;
    }

    // The page is visible again: catch up with what came in meanwhile.
    _drawAgain() {
        if (this._drawingDue) this._scheduleLiveRender(this._isAtPageBottom());
        this._drawingDue = false;
        this._tick();
    }

    _setupCollapsibleSections() {
        // Collapsible sections — clicking anywhere in the header row toggles
        document.querySelectorAll('.section-header').forEach(header => {
            const btn = header.querySelector('.collapse-btn');
            if (!btn) return;
            const hint = document.createElement('span');
            hint.className = 'section-hint';
            header.insertBefore(hint, btn);
            const updateHint = collapsed => { hint.textContent = collapsed ? 'Click to show' : 'Click to hide'; };
            const body = document.getElementById(btn.dataset.target);
            updateHint(body?.classList.contains('collapsed') ?? false);
            header.addEventListener('click', e => {
                if (e.target.closest('.help-icon')) return;
                if (!body) return;
                const collapsed = body.classList.toggle('collapsed');
                btn.classList.toggle('collapsed', collapsed);
                updateHint(collapsed);
            });
        });
    }

    _setupConnectionUi() {
        this.msgTableHead = document.getElementById('msgTableHead');
        this.msgTableBody = document.getElementById('msgTableBody');
        this.emptyState = document.getElementById('emptyState');
        this.activeHashesEl = document.getElementById('activeHashes');
        this.totalRxEl = document.getElementById('totalRx');
        this.totalRepeatersEl = document.getElementById('totalRepeaters');
        this.contactsCountEl = document.getElementById('contactsCount');
        this.contactsHstat = document.getElementById('contactsHstat');
        this.contactsLoadingMsg = document.getElementById('contactsLoadingMsg');
        this.repTableBody = document.getElementById('repTableBody');
        this.soundSelect = document.getElementById('soundSelect');
        this.soundSelect.value = Store.get('sound', this.soundSelect.value);
        this._updateSoundHighlight();
        this.tooltip = document.getElementById('chartTooltip');

        document.getElementById('pauseBtn')?.addEventListener('click', () => {
            if (!this.device) return;
            this.devicePos.release();   // packets from before the click
            this._collecting = !this._collecting;
            this._rememberCapture();
            this._updatePauseBtn();
        });

        this.connectBtn.onclick = () => this.connectBluetooth();

        this.connectUsbBtn = document.getElementById('connectUsbBtn');
        // The USB button is always shown and enabled. If Web Serial isn't
        // available, the click handler explains that — the control never
        // silently disappears (matching how the Bluetooth button behaves).
        if (this.connectUsbBtn) this.connectUsbBtn.onclick = () => this.connectUsb();

        this.connectWifiBtn = document.getElementById('connectWifiBtn');
        // Shown everywhere, but WiFi (raw TCP) only works in the native Android
        // host; in a plain browser the handler explains why and what to use.
        if (this.connectWifiBtn) this.connectWifiBtn.onclick = () => this.connectWifi();

        // Dedicated Disconnect control — only visible (via CSS) while connected.
        document.getElementById('disconnectBtn')?.addEventListener('click', () => this.disconnect());

        document.getElementById('disconnectAlarmClose')?.addEventListener('click', () => this._hideDisconnectAlarm());
        document.getElementById('saveAlarmClose')?.addEventListener('click', () => {
            this._deletedNote = null;
            this._madeRoom = 0;
            document.getElementById('saveAlarm').classList.add('hidden');
        });
    }

    _setupTableInteractions() {
        // Pair-hover: hovering RSSI or SNR highlights both cells for that repeater
        if (this.msgTableBody) {
            this.msgTableBody.addEventListener('mouseover', e => {
                const cell = e.target.closest('.sig-rssi, .sig-snr');
                if (!cell?.dataset.hash) return;
                this.msgTableBody.querySelectorAll('.sig-pair-hover').forEach(el => el.classList.remove('sig-pair-hover'));
                const { hash, col } = cell.dataset;
                this.msgTableBody.querySelectorAll(`[data-hash="${hash}"][data-col="${col}"]`)
                    .forEach(el => el.classList.add('sig-pair-hover'));
            });
            this.msgTableBody.addEventListener('mouseleave', () => {
                this.msgTableBody.querySelectorAll('.sig-pair-hover').forEach(el => el.classList.remove('sig-pair-hover'));
            });
        }

        // See _tablesHeld.
        for (const body of [this.msgTableBody, this.repTableBody, this.msgTableHead]) body?.addEventListener('pointerdown', () => { this._tablePressed = performance.now(); });
        for (const ev of ['click', 'pointercancel', 'dragend']) document.addEventListener(ev, () => { this._tablePressed = null; }, true);
        document.addEventListener('selectionchange', () => { this._markedAt = performance.now(); });
        document.addEventListener('pointerdown', e => { if (!e.target.closest?.('tr.detail-row')) this._markedAt = null; }, true);

        let _resizeTimer;
        window.addEventListener('resize', () => {
            clearTimeout(_resizeTimer);
            _resizeTimer = setTimeout(() => {
                if (this.chartPoints.length) this._scheduleChartRender();
                this._checkTableOverflow(true);
            }, 150);
        });

        // Native host fires this when the Bluetooth adapter is turned back on
        // (e.g. airplane mode off). See native-bridge.js / BleManager.
        window.addEventListener('mc-ble-adapter-on', () => this._maybeReconnect());
        window.addEventListener('mc-usb-changed', () => this._maybeReconnect());

        const bindChartTooltip = (svg, type) => {
            if (!svg) return;
            // Desktop: hover shows a transient preview. A tap/click (here and on
            // touch) pins the infobox via _onChartClick — it then stays put (no
            // auto-hide) until tapped again or dismissed by clicking the infobox.
            svg.addEventListener('mousemove', e => this.showChartTooltip(e, type));
            svg.addEventListener('mouseleave', () => this.hideChartTooltip());
            svg.addEventListener('click', e => this._onChartClick(e, type));
            this._bindChartZoom(svg, type);
        };
        bindChartTooltip(this.rssiChartSvg, 'rssi');
        bindChartTooltip(this.snrChartSvg,  'snr');
        // Click the infobox itself to dismiss it.
        this.tooltip?.addEventListener('click', () => this.hideChartTooltip(true));
        // (It opens at the first click of a double-click and may lie under the second.)
        this.tooltip?.addEventListener('dblclick', e => { e.preventDefault(); this._onChartDblClick(); });

        const snrInCb  = document.getElementById('snrShowIncoming');
        const snrOutCb = document.getElementById('snrShowOutgoing');
        if (snrInCb)  snrInCb.addEventListener('change',  () => { this._snrShowIncoming = snrInCb.checked;  this._scheduleChartRender(); });
        if (snrOutCb) snrOutCb.addEventListener('change', () => { this._snrShowOutgoing = snrOutCb.checked; this._scheduleChartRender(); });

        document.getElementById('msgTableWrap')?.addEventListener('click', e => {
            // Detail row: close on click, or copy hex
            const detailRow = e.target.closest('tr.detail-row');
            if (detailRow) {
                const hexEl = e.target.closest('.raw-hex');
                if (hexEl) {
                    navigator.clipboard.writeText(hexEl.dataset.hex).then(() => {
                        const orig = hexEl.textContent;
                        hexEl.textContent = '✓ copied';
                        setTimeout(() => { hexEl.textContent = orig; }, 1000);
                    });
                } else if (window.getSelection()?.type !== 'Range') {
                    this._closeDetailRow(detailRow);
                }
                return;
            }
            // RSSI or SNR cell: toggle per-repeater detail
            const sigCell = e.target.closest('.sig-rssi, .sig-snr');
            if (sigCell?.dataset.hash) {
                this.toggleDetailRow(sigCell.dataset.hash, sigCell.dataset.col);
                return;
            }
            // Time/type cell: toggle detail for the left-most repeater that has
            // data in this row. Read it straight from the rendered cells (the
            // first cell carrying a data-col) so it matches what's on screen even
            // for disk-sourced columns not in the live column model.
            const rxCell = e.target.closest('.msg-col-rx');
            if (rxCell) {
                const row = rxCell.closest('tr[id^="row-"]');
                const firstSig = row?.querySelector('.sig-snr[data-col], .sig-rssi[data-col]');
                if (firstSig?.dataset.hash) this.toggleDetailRow(firstSig.dataset.hash, firstSig.dataset.col);
            }
        });

        // Click repeater row in Seen Repeaters to select it
        document.getElementById('repTableBody')?.addEventListener('click', e => {
            const row = e.target.closest('tr[data-col]');
            if (!row) return;
            const col = row.dataset.col;
            this._selectRepeater(col === this.selection.col ? null : col);
        });

        // Click column header in Received Packets to select repeater
        document.getElementById('msgTableHead')?.addEventListener('click', e => {
            const th = e.target.closest('th.msg-col-rep[data-col]');
            if (!th) return;
            const col = th.dataset.col;
            this._selectRepeater(col === this.selection.col ? null : col);
        });
    }

    _setupControls() {
        document.getElementById('savedDevices')?.addEventListener('click', e => {
            const quickBtn = e.target.closest('.saved-btn');
            const forgetBtn = e.target.closest('.forget-btn');
            if (quickBtn) { this._beginManualConnect(); this.quickConnect(quickBtn.dataset.id).catch(e => console.error('Quick connect failed:', e)); }
            if (forgetBtn) this.forgetDevice(forgetBtn.dataset.id);
        });

        // Packet position source (see _myLocation) — a header setting because
        // it only affects packets received from now on, not loaded data.
        // Switching to 'device' means the phone's location permission is no
        // longer needed — the native side is told so the next connect flow
        // doesn't demand it. Switching back to 'phone' needs that permission
        // again: start the map's GPS watch right away, which prompts for it
        // (in the Android app via AndroidGeo.startUpdates, in a browser via
        // watchPosition). _locSource itself was restored in the constructor
        // (packets may arrive before this wiring runs); here just sync the
        // control and tell the native side.
        const locSourceSel = document.getElementById('locSourceSelect');
        locSourceSel?.addEventListener('change', () => {
            this.devicePos.release();   // packets from before the switch
            this._locSource = locSourceSel.value;
            Store.set('locSource', this._locSource);
            window.AndroidScreen?.setWantsPhoneLocation?.(this._locSource === 'phone');
            this._updateDeviceLocationRefresh();   // device source needs the 1 Hz position poll
            if (this._locSource === 'phone') this.signalMap?.startWatching?.();
            this.signalMap?.setPositionSource?.(this._locSource);   // "Center on me" tracks the same source
            this._updateLocSourceWarning();
            this._updateFwNote();
        });
        if (locSourceSel) locSourceSel.value = this._locSource;
        window.AndroidScreen?.setWantsPhoneLocation?.(this._locSource === 'phone');

        const ttlSelect  = document.getElementById('ttlSelect');
        const hideSelect = document.getElementById('hideSelect');
        if (ttlSelect) {
            const dflt = ttlSelect.value;   // HTML default (Never)
            ttlSelect.value = Store.get('ttl', dflt);
            // A stored value whose option was removed (e.g. the old 10/30 min)
            // leaves selectedIndex -1 and value "" → +""*1000 = 0 = instant
            // expiry. Fall back to the default in that case.
            if (ttlSelect.selectedIndex < 0) { ttlSelect.value = dflt; Store.set('ttl', dflt); }
            this.windows.retentionMs = TimeWindows.msFromSelect(ttlSelect.value);
            ttlSelect.addEventListener('change', () => {
                const before = this.windows.retentionMs;
                this.windows.retentionMs = TimeWindows.msFromSelect(ttlSelect.value);
                Store.set('ttl', ttlSelect.value);
                this._updateHideSelectOptions();
                this.signalMap?.setDisplayCutoff?.(this.windows.displayCutoff());
                // Longer, and the views reach back as far as that: they have
                // let go of what was about to be deleted.
                if (this.windows.retentionMs > before && !isFinite(this.windows.displayMs)) this._refreshWideView(true, true);
            });
        }
        if (hideSelect) {
            hideSelect.value = Store.get('hide', hideSelect.value);
            this._applyHideSelect();
            hideSelect.addEventListener('change', () => {
                Store.set('hide', hideSelect.value);
                this._applyHideSelect(true);   // user-initiated → show the loading modal if it's slow
            });
        }
        this._updateHideSelectOptions();

        document.getElementById('clearDataBtn')?.addEventListener('click', () => {
            if (this._cantClear()) return;
            if (!confirm('Delete all captured data? This cannot be undone.')) return;
            this._clearAllData();
        });

        document.getElementById('discoverBtn')?.addEventListener('click', () => this.startDiscoverSequence(0x0F).catch(e => console.error('Discover failed:', e)));

        document.getElementById('repeaterNoticeClose')?.addEventListener('click', () => document.getElementById('repeaterNotice')?.classList.add('hidden'));

        this.soundSelect?.addEventListener('change', () => {
            Store.set('sound', this.soundSelect.value);
            this._updateSoundHighlight();
            // Show/hide the speaker icon in the Android notification.
            this._refreshNativeStatus();
        });

        // Keep screen on
        const keepScreenChk = document.getElementById('keepScreenChk');
        if (keepScreenChk) {
            keepScreenChk.checked = this._keepScreenOn;
            keepScreenChk.addEventListener('change', () => {
                this._keepScreenOn = keepScreenChk.checked;
                Store.set('keepScreenOn', keepScreenChk.checked);
                this._syncWakeLock();
            });
        }

        // Auto-reconnect: retry the last device when an established connection
        // drops unexpectedly (off by default).
        const autoReconnectChk = document.getElementById('autoReconnectChk');
        const autoReconnectWrap = document.getElementById('autoReconnectWrap');
        const canAutoReconnect = this._canAutoReconnect();
        this._autoReconnect = canAutoReconnect && Store.bool('autoReconnect', false);
        // Hide the toggle entirely where a silent reconnect is impossible —
        // most notably a mobile browser over Web Bluetooth, where every
        // connection forces a user-gesture + system device picker and there is
        // no getDevices() to reconnect quietly. Showing the option there would
        // be misleading (it could never actually fire).
        if (autoReconnectWrap && !canAutoReconnect) {
            autoReconnectWrap.classList.add('hidden');
        }
        if (autoReconnectChk && canAutoReconnect) {
            autoReconnectChk.checked = this._autoReconnect;
            autoReconnectChk.addEventListener('change', () => {
                this._autoReconnect = autoReconnectChk.checked;
                Store.set('autoReconnect', autoReconnectChk.checked);
                if (!this._autoReconnect) this._cancelAutoReconnect();
            });
        }

        // UI scale
        const uiScaleSelect = document.getElementById('uiScaleSelect');
        if (uiScaleSelect) {
            const applyUiScale = v => {
                document.documentElement.classList.remove('ui-small', 'ui-large', 'ui-larger');
                if (v === 'small')  document.documentElement.classList.add('ui-small');
                if (v === 'large')  document.documentElement.classList.add('ui-large');
                if (v === 'larger') document.documentElement.classList.add('ui-larger');
            };
            const initial = Store.get('uiScale', 'normal');
            uiScaleSelect.value = initial;
            applyUiScale(initial);
            uiScaleSelect.addEventListener('change', () => {
                applyUiScale(uiScaleSelect.value);
                Store.set('uiScale', uiScaleSelect.value);
            });
        }

        // Theme toggle
        const themeBtn = document.getElementById('themeToggleBtn');
        if (themeBtn) {
            const applyTheme = light => {
                document.documentElement.classList.toggle('light-theme', light);
                themeBtn.textContent = light ? '🌙' : '☀️';
                // Edge-to-edge: match the Android status/nav-bar icon colour to the
                // theme (light theme → dark icons, and vice versa). No-op on web.
                try { window.AndroidScreen?.setLightSystemBars?.(light); } catch (_) {}
            };
            let isLight = Store.get('theme') === 'light';
            applyTheme(isLight);
            themeBtn.addEventListener('click', () => {
                isLight = !isLight;
                applyTheme(isLight);
                Store.set('theme', isLight ? 'light' : 'dark');
                this._renderCharts();
                this.signalMap?.applyTheme();
                // The SNR/RSSI cell colours are INLINE styles baked by
                // _signalColor at render time with the then-current theme's
                // lightness — nothing re-resolves them on a theme flip, so
                // without a re-render the old theme's colours sit on the new
                // background (dark-theme values are ~1.3:1 on white; found by
                // the F-Droid on-device review). Rebuild both tables.
                this._renderRepTable();
                this._lastColKey = null;     // header dots too (it skips an unchanged column set)
                this._renderMsgTable();
                this._updateCornerNotices();
            });
        }

        // Point size controls
        this._dotSize    = Store.num('dotSize', 1);
        this._sphereSize = Store.num('sphereSize', 1);

        const dotSizeInput = document.getElementById('dotSizeInput');
        const dotSizeVal   = document.getElementById('dotSizeVal');
        if (dotSizeInput) {
            dotSizeInput.value = this._dotSize;
            if (dotSizeVal) dotSizeVal.textContent = this._dotSize;
            dotSizeInput.addEventListener('input', () => {
                this._dotSize = parseFloat(dotSizeInput.value);
                if (dotSizeVal) dotSizeVal.textContent = this._dotSize;
                Store.set('dotSize', this._dotSize);
                this._scheduleChartRender();
            });
        }

        const sphereSizeInput = document.getElementById('sphereSizeInput');
        const sphereSizeVal   = document.getElementById('sphereSizeVal');
        if (sphereSizeInput) {
            sphereSizeInput.value = this._sphereSize;
            if (sphereSizeVal) sphereSizeVal.textContent = this._sphereSize;
            sphereSizeInput.addEventListener('input', () => {
                this._sphereSize = parseFloat(sphereSizeInput.value);
                if (sphereSizeVal) sphereSizeVal.textContent = this._sphereSize;
                Store.set('sphereSize', this._sphereSize);
                this.signalMap?.setSphereSize(this._sphereSize);
            });
        }

        const repeaterHead = document.querySelector('.rep-table thead');
        if (repeaterHead) {
            repeaterHead.addEventListener('click', e => {
                if (e.target.closest('.help-icon')) return;
                const th = e.target.closest('th[data-sort-key]');
                if (!th) return;
                const key = th.dataset.sortKey;
                if (this.repeaterSortKey === key) {
                    this.repeaterSortDir *= -1;
                } else {
                    this.repeaterSortKey = key;
                    this.repeaterSortDir = key === 'id' ? 1 : -1;
                }
                repeaterHead.querySelectorAll('th').forEach(t => t.classList.remove('sort-asc', 'sort-desc'));
                th.classList.add(this.repeaterSortDir === 1 ? 'sort-asc' : 'sort-desc');
                this._renderRepTable();
            });
        }
    }

    _setupFiltersAndNotices() {
        this.packetRateEl   = document.getElementById('packetRate');
        this.msgFilterCountEl = document.getElementById('msgFilterCount');

        const msgFilterInput = document.getElementById('msgFilter');
        const msgFilterClear = document.getElementById('msgFilterClear');
        const msgFilterApplied = document.getElementById('msgFilterApplied');
        if (msgFilterInput) {
            msgFilterInput.addEventListener('input', () => {
                this._msgFilter = msgFilterInput.value;
                const active = !!this._msgFilter;
                msgFilterInput.classList.toggle('has-value', active);
                msgFilterClear?.classList.toggle('hidden', !active);
                msgFilterApplied?.classList.toggle('hidden', !active);
                this._renderMsgTable();     // instant: narrows the loaded page
                // Disk-wide: repaginate over the matching-hash index once the
                // typing settles (each rebuild is a full history scan).
                clearTimeout(this._msgFilterTimer);
                this._msgFilterTimer = setTimeout(() => this._repaginateIfNarrowChanged(), 300);
            });
        }
        if (msgFilterClear) {
            msgFilterClear.addEventListener('click', () => {
                this._msgFilter = '';
                if (msgFilterInput) { msgFilterInput.value = ''; msgFilterInput.classList.remove('has-value'); }
                msgFilterClear.classList.add('hidden');
                msgFilterApplied?.classList.add('hidden');
                clearTimeout(this._msgFilterTimer);
                this._repaginateIfNarrowChanged();   // drop the filter index, back to plain paging
                this._renderMsgTable();
                msgFilterInput?.focus();
            });
        }
        this.exportCsvBtn = document.getElementById('exportCsvBtn');
        this.exportCsvBtn?.addEventListener('click', () => this._exportCsv());

        const importCsvInput = document.getElementById('importCsvInput');
        document.getElementById('importCsvBtn')?.addEventListener('click', () => importCsvInput?.click());
        importCsvInput?.addEventListener('change', () => {
            const files = importCsvInput.files;
            if (files && files.length) { this._importCsvFiles(files).catch(e => console.error('CSV import failed:', e)); importCsvInput.value = ''; }
        });

        const fsBtn = document.getElementById('mapFullscreenBtn');
        if (fsBtn) {
            const mapContainer = document.querySelector('.map-container');
            fsBtn.addEventListener('click', () => {
                if (!document.fullscreenElement) {
                    // Remember where the page was scrolled so we can return there
                    // on exit — entering fullscreen resets the document scroll.
                    this._preFsScrollY = window.scrollY || window.pageYOffset || 0;
                    mapContainer?.requestFullscreen().catch(() => {});
                } else {
                    document.exitFullscreen();
                }
            });
            document.addEventListener('fullscreenchange', () => {
                const isFs = !!document.fullscreenElement;
                fsBtn.textContent = isFs ? '✕' : '⛶';
                fsBtn.title = isFs ? 'Exit fullscreen' : 'Fullscreen';
                if (!isFs) {
                    // Restore the page scroll after leaving fullscreen. The reset
                    // can land a frame or two later (especially in the Android
                    // WebView), so re-apply across a few ticks.
                    const y = this._preFsScrollY || 0;
                    const restore = () => window.scrollTo(0, y);
                    restore();
                    requestAnimationFrame(restore);
                    setTimeout(restore, 60);
                    setTimeout(restore, 200);
                }
            });
        }

        const repFilterInput = document.getElementById('repFilter');
        const repFilterClear = document.getElementById('repFilterClear');
        const repFilterApplied = document.getElementById('repFilterApplied');
        if (repFilterInput) {
            repFilterInput.addEventListener('input', () => {
                this.selection.setFilterTerms(repFilterInput.value
                    .split(',').map(s => s.trim().toUpperCase().replace(/^!/, '')).filter(Boolean));
                const active = this.selection.filterActive;
                repFilterInput.classList.toggle('has-value', active);
                repFilterClear?.classList.toggle('hidden', !active);
                repFilterApplied?.classList.toggle('hidden', !active);
                this._applyRepFilter();
            });
        }
        if (repFilterClear) {
            repFilterClear.addEventListener('click', () => {
                this.selection.setFilterTerms([]);
                if (repFilterInput) { repFilterInput.value = ''; repFilterInput.classList.remove('has-value'); }
                repFilterClear.classList.add('hidden');
                repFilterApplied?.classList.add('hidden');
                this._applyRepFilter();
                repFilterInput?.focus();
            });
        }

        const repExpandCb   = document.getElementById('repExpandTable');
        const repLogScroll  = document.getElementById('repTableScroll');
        const applyRepExpand = expanded => {
            repLogScroll?.classList.toggle('expanded', expanded);
            if (repExpandCb) repExpandCb.checked = expanded;
            Store.set('repExpand', expanded);
        };
        if (repExpandCb) {
            repExpandCb.addEventListener('change', () => applyRepExpand(repExpandCb.checked));
            applyRepExpand(Store.bool('repExpand', false));
        }

        // These are position:fixed. The Text-size feature (and the ≥1024px
        // desktop rule) puts a transform on <body>, which makes <body> the
        // containing block for fixed descendants — they'd then anchor to the
        // document instead of the viewport (rendering off-screen, and sizing
        // their 100vh at the scale factor). Re-parent them to <html> (never
        // transformed) so they stay truly viewport-fixed. The modal overlays
        // (help / WiFi / alarms) hit the same trap, so include them.
        for (const id of ['filterNotice', 'selNotice', 'helpModal', 'wifiModal', 'disconnectAlarm', 'saveAlarm', 'loadingModal']) {
            const el = document.getElementById(id);
            if (el) document.documentElement.appendChild(el);
        }
        // While the map fills the screen, only what is inside it can be seen.
        document.addEventListener('fullscreenchange', () => {
            for (const id of ['disconnectAlarm', 'saveAlarm', 'loadingModal']) (document.fullscreenElement ?? document.documentElement).append(document.getElementById(id));
        });
        // The filter bar lies at the top of the window: make room for it, or it
        // covers the buttons there, which can't be scrolled any further down. Nor
        // should it or the other notice lie over what the page is scrolled to.
        const notices = ['filterNotice', 'selNotice'].map(id => document.getElementById(id));
        const makeRoom = new ResizeObserver(() => {
            this._barHeight = notices[0].offsetHeight;
            const page = document.documentElement.style;
            page.paddingTop = this._barHeight ? `calc(${this._barHeight}px - var(--inset-top))` : '';
            page.scrollPaddingTop = Math.max(...notices.map(n => n.getBoundingClientRect().bottom)) + 'px';
        });
        for (const n of notices) if (n) makeRoom.observe(n);
        document.getElementById('filterNoticeClear')?.addEventListener('click', () => {
            this.selection.setFilterTerms([]);
            const inp = document.getElementById('repFilter');
            if (inp) { inp.value = ''; inp.classList.remove('has-value'); }
            document.getElementById('repFilterClear')?.classList.add('hidden');
            document.getElementById('repFilterApplied')?.classList.add('hidden');
            this._applyRepFilter();
        });
        document.getElementById('selNoticeFilter')?.addEventListener('click', () => {
            const col = this.selection.col;
            if (!col) return;
            const term = this.displayId(col).toUpperCase();
            const inp = document.getElementById('repFilter');
            if (inp) { inp.value = term; inp.classList.add('has-value'); }
            document.getElementById('repFilterClear')?.classList.remove('hidden');
            document.getElementById('repFilterApplied')?.classList.remove('hidden');
            this.selection.setFilterTerms([term]);
            this._selectRepeater(null);   // clears selection; _applyRepFilter called via _updateCornerNotices inside
            this._applyRepFilter();
        });
        document.getElementById('selNoticeClear')?.addEventListener('click', () => {
            this._selectRepeater(null);
        });

        window.addEventListener('beforeunload', e => {
            if (this._unsavedRxCount > 0) {
                e.preventDefault();
                e.returnValue = '';
            }
        });
    }

    _initDebug() {
        const btn  = document.getElementById('debugInject');
        const inp  = document.getElementById('debugRepeater');
        const fbk  = document.getElementById('debugFeedback');
        if (!btn || !inp) return;

        const inject = () => {
            const raw = inp.value.trim();
            if (!raw) return;
            let repeater;
            if (raw.toLowerCase() === 'direct') {
                repeater = 'direct';
            } else {
                let hex = raw.replace(/^!/, '').toLowerCase();
                if (!/^[0-9a-f]+$/.test(hex)) {
                    if (fbk) { fbk.textContent = 'hex digits only'; setTimeout(() => fbk.textContent = '', 1500); }
                    return;
                }
                if (hex.length % 2) hex = '0' + hex;
                repeater = hex;
            }
            // Unique payload so each inject creates a fresh row, not a merge
            const fakeHex = 'debug-' + Date.now().toString(16) + '-' + Math.random().toString(16).slice(2);
            const hash    = this._hashPayload(fakeHex);
            const rssi    = -60 - Math.floor(Math.random() * 50);
            const snr     = Math.round((Math.random() * 25 - 10) * 10) / 10;
            this._ingestPacket(hash, repeater, 'Flood Debug', fakeHex, snr, rssi, { debug: true }, null, { source: 'debug', ...this._myLocation() });
            if (fbk) {
                const col = this.columns.resolve(repeater);
                fbk.textContent = `→ column ${this.displayId(col)}`;
                setTimeout(() => fbk.textContent = '', 2500);
            }
        };

        btn.addEventListener('click', inject);
        inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); inject(); } });
    }

    // Append a drag-to-resize handle below `target` that adjusts its height
    // between `minHeight` and the viewport. Shared by the signal charts and the
    // 3D map container.
    _attachResizeHandle(target, handleClass, minHeight, host = null) {
        const handle = document.createElement('div');
        handle.className = handleClass;
        // With a host (the charts' footer row) the handle joins it on the
        // right; otherwise it sits directly under the target as before.
        if (host) host.appendChild(handle);
        else target.insertAdjacentElement('afterend', handle);
        let startY = 0, startH = 0;
        const onMove = e => {
            const cy = e.touches ? e.touches[0].clientY : e.clientY;
            const scale = target.getBoundingClientRect().height / target.offsetHeight || 1;
            target.style.height = Math.max(minHeight, Math.min(window.innerHeight / scale - 80, startH + (cy - startY) / scale)) + 'px';
        };
        const onUp = () => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('touchmove', onMove);
            document.removeEventListener('mouseup', onUp);
            document.removeEventListener('touchend', onUp);
        };
        handle.addEventListener('mousedown', e => {
            e.preventDefault();
            startY = e.clientY; startH = target.offsetHeight;
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
        });
        handle.addEventListener('touchstart', e => {
            e.preventDefault();
            startY = e.touches[0].clientY; startH = target.offsetHeight;
            document.addEventListener('touchmove', onMove, { passive: false });
            document.addEventListener('touchend', onUp);
        }, { passive: false });
    }

    _initSignalMap() {
        const canvas = document.getElementById('mapCanvas');
        if (!canvas) return;

        // Resize handle — same pattern as chart resize handles
        const mapContainer = document.querySelector('.map-container');
        if (mapContainer) this._attachResizeHandle(mapContainer, 'map-resize-handle', 200);

        const sourceSel = document.getElementById('mapSourceSelect');
        const savedSource = Store.get('mapSource', '');
        if (sourceSel && savedSource) sourceSel.value = savedSource;

        try {
            this.signalMap = new Signal3DMap({
                canvas,
                btnEl:         document.getElementById('enableLocationBtn'),
                statusEl:      document.getElementById('locationStatus'),
                centerBtnEl:   document.getElementById('centerOnMeBtn'),
                centerNoPosEl: document.getElementById('centerNoPos'),
                emptyEl:       document.getElementById('mapEmpty'),
                infoEl:        document.getElementById('mapInfo'),
                colorFor:      col => this.getRepeaterColor(col),
                displayId:     col => this.displayId(col),
                onFollowChange: on => {
                    const b = document.getElementById('centerOnMeBtn');
                    if (!b) return;
                    b.classList.toggle('active', on);
                    b.setAttribute('aria-pressed', on ? 'true' : 'false');
                },
                nameForCol:    col => this.contacts.nameForCol(col),
                isLiveCapture: () => this._collecting,   // tiles follow the user only while live
                isDarkMode:    () => !document.documentElement.classList.contains('light-theme'),
                initialSource:  sourceSel?.value,
                initialSphereSize: this._sphereSize,
                initialPerspSize: Store.bool('perspSize', true),
                showDevice:    Store.bool('showDevice', false),
                onSelect:      col => {
                    this._selectRepeater(col);
                },
                onViewChange:  (bbox, mpp) => {
                    // Zoom/pan → re-query a finer disk grid for the now-visible
                    // region, and remember it so the live refresh keeps that zoom
                    // instead of snapping to full extent.
                    if (!this.model.ready) return;
                    // Small moves don't need a re-query: the previous detail grid
                    // over-covers the view, so only react once the camera has
                    // moved a quarter of the span or zoomed by ≥25%. (Skipped
                    // moves don't update _lastMapView, so drift accumulates and
                    // eventually crosses the threshold.)
                    const lv = this._lastMapView;
                    if (lv) {
                        const spanLat = lv.bbox.maxLat - lv.bbox.minLat;
                        const spanLon = lv.bbox.maxLon - lv.bbox.minLon;
                        const dLat = Math.abs((bbox.minLat + bbox.maxLat) - (lv.bbox.minLat + lv.bbox.maxLat)) / 2;
                        const dLon = Math.abs((bbox.minLon + bbox.maxLon) - (lv.bbox.minLon + lv.bbox.maxLon)) / 2;
                        const zoomRatio = (mpp && lv.mpp)
                            ? Math.max(mpp, lv.mpp) / Math.max(1e-9, Math.min(mpp, lv.mpp))
                            : Infinity;
                        if (zoomRatio < 1.25 && dLat < spanLat * 0.25 && dLon < spanLon * 0.25) return;
                    }
                    this._lastMapView = { bbox, mpp };
                    this.mapCache.refresh(bbox, mpp);
                },
                onFilter:      col => {
                    if (!col) return;
                    const term = this.displayId(col).toUpperCase();
                    const input = document.getElementById('repFilter');
                    const clear = document.getElementById('repFilterClear');
                    const applied = document.getElementById('repFilterApplied');
                    if (input) { input.value = term; input.classList.add('has-value'); }
                    clear?.classList.remove('hidden');
                    applied?.classList.remove('hidden');
                    this.selection.setFilterTerms([term]);
                    this._applyRepFilter();
                    document.getElementById('repeaterWrap')
                        ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                },
                onRemoveMarker: (col, pubKeyFullHex) => {
                    if (pubKeyFullHex && this._mapPins.has(pubKeyFullHex)) {
                        this._mapPins.delete(pubKeyFullHex);
                        this._updateMapPins();
                        this._updateCornerNotices();
                    }
                },
                onPinMarker: (col, pubKeyFullHex) => {
                    if (pubKeyFullHex) {
                        this._mapPins.add(pubKeyFullHex);
                        this._updateMapPins();
                        this._updateCornerNotices();
                    }
                },
                onToggleMapPin: col => this._toggleMapPinForCol(col),
            });
            // "Center on me" tracks the same source as packet geotagging
            // (restored into _locSource before the map exists).
            this.signalMap.setPositionSource(this._locSource);
        } catch (_) {
            this.signalMap = null;
            document.getElementById('mapWrap')?.classList.add('map-offline');
            const emptyEl = document.getElementById('mapEmpty');
            if (emptyEl) {
                emptyEl.classList.remove('hidden');
                emptyEl.textContent = '3D map unavailable — WebGL is not supported or disabled in this browser.';
            }
            return;
        }

        // Native wrapper calls this the moment the location permission becomes
        // available (granted during the BLE/USB/WiFi connect flow). Start the
        // map's GPS watch right away so capture is geotagged from connect time —
        // no detour to the 3D map's "Enable location" button. startWatching()
        // guards against a double-start, so repeated calls are harmless.
        window.__mcLocationPermissionGranted = () => {
            this.signalMap?.startWatching?.();
        };

        sourceSel?.addEventListener('change', () => {
            this.signalMap.setMapSource(sourceSel.value);
            Store.set('mapSource', sourceSel.value);
        });

        this._setupMapSettings();
    }

    _setupMapSettings() {
        // Settings gear panel
        const settingsBtn   = document.getElementById('mapSettingsBtn');
        const settingsPanel = document.getElementById('mapSettingsPanel');
        if (settingsBtn && settingsPanel) {
            settingsBtn.addEventListener('click', e => {
                e.stopPropagation();
                settingsPanel.classList.toggle('hidden');
            });
            document.addEventListener('click', e => {
                if (!settingsPanel.contains(e.target) && e.target !== settingsBtn)
                    settingsPanel.classList.add('hidden');
            });
        }

        const showLinesChk      = document.getElementById('showLinesChk');
        const showMarkerChk     = document.getElementById('showMarkerChk');
        const showDeviceChk     = document.getElementById('showDeviceChk');
        const perspSizeChk      = document.getElementById('perspSizeChk');
        showLinesChk?.addEventListener('change', () => {
            this.signalMap?.setShowLines(showLinesChk.checked);
            Store.set('showLines', showLinesChk.checked);
        });
        showMarkerChk?.addEventListener('change', () => {
            this.signalMap?.setShowMarker(showMarkerChk.checked);
            Store.set('showMarker', showMarkerChk.checked);
        });
        showDeviceChk?.addEventListener('change', () => {
            this._showDeviceMarker = showDeviceChk.checked;
            this.signalMap?.setShowDeviceMarker(showDeviceChk.checked);
            Store.set('showDevice', showDeviceChk.checked);
            this._updateDeviceLocationRefresh();   // start/stop position polling
        });
        perspSizeChk?.addEventListener('change', () => {
            this.signalMap?.setPerspSize(perspSizeChk.checked);
            Store.set('perspSize', perspSizeChk.checked);
        });
        // Restore saved values into the controls (the map itself was already
        // constructed with the same Store-backed defaults above).
        const showLines = Store.bool('showLines', true);
        if (showLinesChk)  { showLinesChk.checked  = showLines;  this.signalMap?.setShowLines(showLines); }
        const showMarker = Store.bool('showMarker', true);
        if (showMarkerChk) { showMarkerChk.checked = showMarker; this.signalMap?.setShowMarker(showMarker); }
        const showDevice = Store.bool('showDevice', false);
        this._showDeviceMarker = showDevice;
        if (showDeviceChk) { showDeviceChk.checked = showDevice; this.signalMap?.setShowDeviceMarker(showDevice); }
        if (perspSizeChk)    perspSizeChk.checked    = Store.bool('perspSize', true);

        document.getElementById('showAllRepeatersBtn')?.addEventListener('click', () => this._toggleAllRepeatersOnMap());
        document.getElementById('centerOnMeBtn')?.addEventListener('click', () => this.signalMap?.toggleFollowUser());
    }

    _contactsWithGps() {
        // Every known repeater column — the same set shown in Seen Repeaters —
        // not just those in the live RAM window (the "Show all repeaters did
        // nothing for loaded data" bug).
        return this.contacts.withGps(this.columns.list);
    }

    _allRepeatersShown() {
        const withGps = this._contactsWithGps();
        return withGps.length > 0 && withGps.every(c => this._mapPins.has(c.pubKeyFullHex));
    }

    _toggleAllRepeatersOnMap() {
        if (this._allRepeatersShown()) {
            this._mapPins.clear();
        } else {
            for (const c of this._contactsWithGps()) this._mapPins.add(c.pubKeyFullHex);
        }
        this._updateMapPins();
        this._updateCornerNotices();
        this._updateShowAllBtn();
    }

    _updateShowAllBtn() {
        const btn = document.getElementById('showAllRepeatersBtn');
        if (!btn) return;
        btn.textContent = this._allRepeatersShown() ? 'Hide all repeaters' : 'Show all repeaters';
    }

    _initHelpSystem() {
        const verEl = document.getElementById('appVersion');
        if (verEl) {
            verEl.textContent = 'v' + APP_VERSION;
            if (/-/.test(APP_VERSION)) {
                verEl.classList.add('app-version-dev');
                verEl.title = `Development build towards ${APP_VERSION.replace(/-.*/, '')} — not a release`;
            }
        }
        const HELP = {
            'active':
                'Unique packets in the current display window. Data outside the window is still stored (see Auto-remove) but not shown (see Display).',
            'totalrx':
                'All packet arrivals this session. The same packet heard via two different repeaters counts as two.',
            'save-warn':
                'The app can\'t write the packets to disk, most likely because the storage of this device is full. They are kept in memory and will be saved as soon as there is space again. If the app is closed before that, they are lost. (An export contains them, too.)',
            'repeaters-count':
                'Distinct repeaters visible in the current display window. More may be stored but hidden.',
            'contacts':
                'Nodes known from the contact list synced from your device (name, public key, GPS position). Used to label repeaters, show their position on the 3D map, and resolve short IDs. Updated automatically on connect and when new adverts arrive.',
            'contact-unknown':
                'This repeater is not in the contact list and hasn\'t responded to discovery yet. If you know roughly where it is, try the "Discover nodes" button — it may respond and reveal its name and position. Connecting your device via Bluetooth and syncing contacts can also help significantly.',
            'contact-no-gps':
                'The owner of this node hasn\'t configured its position.',
            'sound':
                'off = silent. disconnect only = no per-packet sound, just an alarm if the connection drops unexpectedly. short / medium / long play sounds of increasing duration (long is 4× short). A short wooden knock marks a packet with a NEW hash; every reception (including repeats of the same packet via other repeaters) then adds a bell note whose pitch shifts with SNR — higher SNR → higher pitch. One packet heard via five repeaters = one knock + five pitched notes. When a repeater filter is active, the sound plays only for packets from the filtered repeater(s). Any non-off setting also sounds an alarm when an established connection drops unexpectedly. Setting is remembered across sessions.',
            'ttl':
                'Data older than this window is permanently deleted — packets, signal history, seen repeaters, and 3D map points all expire together. Collision labels are recalculated when their evidence ages out. "Never" keeps everything for the whole session (set automatically on CSV import) — but note that when Auto-remove is "Never", the Display window below also bounds how much is held in memory, so the heap can\'t grow without limit on long runs.',
            'display':
                'How far back to look when displaying data. With a finite Auto-remove it deletes nothing — data outside this window is still stored and continues to influence repeater ID merging and collision detection. "All" shows the full storage window. When Auto-remove is "Never", anything older than this window is dropped from memory too (a finite Display window is what keeps a multi-hour session from exhausting memory and crashing). Can only be set equal to or shorter than Auto-remove.',
            'keepscreen':
                'This could be necessary in a mobile browser to keep collection running — when the screen turns off, the browser suspends JavaScript and stops capturing. In the Android app, collection runs in a background service so the screen can be off without losing data — unless the system\'s battery optimization is active and kills the service. Setting is remembered across sessions.',
            'repeater':
                'The repeaters heard within the Display window, with the number of packets (RX) and the best values (Max) of that time. "direct" = flood-routed packet received at first hop. Otherwise the ID of the last forwarding repeater. Click a row to select that repeater — dims others in all views (charts, Received packets, 3D map); click again to deselect. Click a column header to sort by that field; click again to reverse. See "Help" → Repeater ID prefix resolution for how partial IDs and collision labels work.',
            'chart-snr':
                'Click a dot to select that repeater — dims others across both charts, Seen Repeaters, Received Packets, and the 3D map — and open that packet\'s row in Received Packets; click the same dot again (or elsewhere) to close it and deselect. A notice appears top-right with options to filter or deselect. Hover or tap a point to see its exact ID, SNR/RSSI, time (to the millisecond) and packet type in a small box — and, for a clustered point, how many receptions it represents; click the box to dismiss it. Circles (●) = incoming SNR; stars (★) = outgoing SNR reported by the remote node via Discover. Zoom the time axis with the mouse wheel, by dragging across a region, or by pinching with two fingers; once zoomed, pan with a one-finger drag or a horizontal (or Shift+) wheel — and while measuring, a window left at the right edge keeps following new packets. Double-click or Reset zoom to return to the full view.',
            'chart-interact':
                'Click a dot to select that repeater — dims others across both charts, Seen Repeaters, Received Packets, and the 3D map — and open that packet\'s row in Received Packets; click the same dot again (or elsewhere) to close it and deselect. A notice appears top-right with options to filter or deselect. Hover or tap a point to see its exact ID, RSSI/SNR, time (to the millisecond) and packet type in a small box — and, for a clustered point, how many receptions it represents; click the box to dismiss it. Zoom and pan the time axis just like the SNR chart (wheel, drag a region, or pinch; double-click or Reset zoom to reset) — both charts share one window, and while measuring a window kept at the right edge follows new packets. The shaded area shows the estimated noise floor (RSSI − SNR); the dashed grey line is the noise floor as measured by the connected radio itself (read every ~10 s), which also covers quiet stretches with no packets.',
            'rate':
                'Packets received in the last 60 seconds (rolling). Resets to 0 when the network goes quiet.',
            'rep-filter':
                'Comma-separated list of repeater IDs to keep visible. Matching is prefix-based and works either way — "3E" matches "3E2F1234" and vice versa. A combined label such as "1234/1289" keeps the packets that may be from either of the two. Affects Seen Repeaters, charts, Received Packets, and the 3D map. A bar at the top of the window reminds you of an active filter.',
            'messages':
                'Click any RSSI or SNR cell to expand full packet detail and raw hex, including reception time with millisecond precision. Click the hex string in an expanded row to copy it to the clipboard. Click a repeater column header to select that repeater — syncs with Seen Repeaters, charts, and 3D map. Repeater columns are ordered by: packets received in the last 5 min (desc), then how many of the newest packets on the first page came via that repeater, then last RSSI, last SNR, total RX count, then alphabetically.',
            'tools':
                'Shown while a companion radio is connected. RX gain (firmware v1.18.0+): "Boosted" is the radio chip\'s boosted receive gain (on by default — off lowers sensitivity and so the RSSI/SNR you measure); "External LNA" is the extra receive amplifier some boards have (e.g. Heltec V4) and appears only on those. Both are saved on the radio. Keep them the same when comparing measurements. TX power: the radio\'s transmit power, read from the device; "Set" changes it on the device (saved there, applies immediately) — the allowed maximum is reported by the radio itself. Trace: sends a trace along a path of repeater IDs and shows the SNR measured at every hop. A single ID (e.g. "5E", or a longer "5E9F") is a round trip to that neighbour: ↑ is how well the repeater heard you, ↓ how well you heard it back. For a longer route, give the way out and back, e.g. "5E,8A,5E". All IDs must be the same length (2, 4 or 8 hex digits). With a repeater selected, an empty field traces to that repeater. The trace also appears as a "Trace" row in Received packets. Restart device: restarts the radio (after a confirmation); the app reconnects by itself once it is back (over Bluetooth in a browser it asks you to connect again), without the disconnect alarm. With older firmware (before v1.18) a restart can, rarely, wipe the settings and key of nRF52 boards such as the T1000-E — keep a backup.',
            'cli':
                'Shown while a repeater is connected over USB, or a companion radio with firmware v1.18.0 or newer (protocol v14). Type a CLI command (e.g. "ver", "get tx", "set tx 20", "get radio.rxgain"; on a repeater also "neighbors", "clock") and press Enter or Send; the reply appears above. ↑/↓ recall earlier commands. While a command is running, the app pauses its own background polling so the reply isn\'t mixed with it. Commands that would stop the capture or restart/erase the device ask for confirmation first; "reboot" (or the Restart button) reconnects by itself afterwards (over Bluetooth in a browser it asks you to connect again). Settings changed with "set" are saved on the device; some (radio parameters) take effect only after a restart.',
            'msg-filter':
                'Keeps only the packets that match what you type — a case-insensitive substring search across several fields at once: the packet type (full or abbreviated, e.g. "advert", "GT", "trace"), a repeater\'s short ID or its synced contact name, the decoded message text and sender (when available — most traffic is encrypted, so this is often empty), and the raw packet hex. The count next to the box shows matching / total. Clear with the ✕.',
            'msg-type':
                'Type abbreviations — AD: Advert · GT: GroupText · TR: Trace · RS: Response · RQ: Request · AQ: AnonRequest · PN: Ping · TX: TextMessage · PT: Path · CT: Control · PV: Private · RD: Repeater DSC (discover response, includes uplink SNR). Full type is shown in the expanded row.',
            'signal3d':
                'Interactive 3D map of received signal quality. Each dot is positioned at your GPS location at reception time; height reflects SNR (taller = higher SNR). Click a dot to select that repeater — shows an info panel and syncs the selection across Seen Repeaters, charts, and Received Packets. When the repeater\'s own position is known, the info panel offers an eye button (turn the camera toward it) and a pushpin (keep it on the map — tilted = shown only temporarily, upright = kept permanently). "Center on me" is a toggle — it recentres on your location and then follows you as you move (the camera tracks your GPS); press it again, or pan/rotate the map yourself, to stop following. "Show all repeaters" adds every known position. Use ⚙ (top right) to change map source, dot size, guide lines, your own location marker, and the connected device\'s own location (an upside-down blue cone, shown when the radio or repeater reports a position). Navigation: drag to pan · scroll/pinch to zoom · two-finger twist (or right-drag) to tilt/rotate. Zooming out past the map grows it to cover what you see (up to about 30 km around), so repeaters a few km away can be brought into view.',
            'device-location':
                'Shows the connected device\'s own position on the map (an upside-down blue cone). While this is on, the app keeps asking the radio for its location, which means more constant work and can drain the battery faster. If you don\'t need it, turn it off.',
            'nav-no-pos-phone':
                '"Center on me" follows this phone\'s / browser\'s position, but there is no GPS fix yet — location is not enabled/allowed, or a fix hasn\'t arrived. Tap "Enable location" or wait for a fix. Later, without a signal, it stays at the last known position.',
            'nav-no-pos-device':
                '"Center on me" follows the MeshCore device\'s position (per the "Packet position from" setting), but none is known — no device is connected, or the connected device has no GPS fix and no configured position.',
            'loc-warn-phone':
                'Packets are being captured WITHOUT a position: the app doesn\'t know where this phone / computer is now. Either location is not enabled/allowed, or a GPS fix hasn\'t arrived yet, or the last position is too old: when the updates stop, the app uses it for another 30 s if you were moving, otherwise for 2 minutes. (In a browser, updates stop while the page is hidden behind another tab or window; there the position of a computer that wasn\'t moving stays valid.) An error of a kilometer or more (±) means that this phone knows its position only roughly: the app is allowed only an approximate location, or GPS is off. Packets are stored and measured normally, but they will not appear on the 3D map. Enable (precise) location with the button on the 3D map, check that GPS is turned on, or wait for a GPS fix.',
            'loc-warn-device':
                'Packets are being captured WITHOUT a position: the connected MeshCore device reports none — it has no GPS fix and no configured position. Packets are stored and measured normally, but they will not appear on the 3D map.',
            'loc-source':
                'Where newly received packets get their map position from — already captured data keeps the positions it was stored with. "This phone / browser" (the default) stamps each packet with this device\'s own GPS fix and needs the location permission. Without a GPS signal, the Android app helps itself with the position from WiFi and mobile networks if that is accurate to 100 m; when it has no current position, packets are stored without one and a warning appears next to this setting. "MeshCore device" instead uses the position the connected radio reports (re-read about once a second), so no phone location permission is needed — handy when the radio moves separately from you (mounted on a car while you measure from a laptop without GPS, or on a dog\'s collar roaming the garden). For packets to appear on the map, the radio needs a GPS fix or, with its GPS off, a configured position. With firmware v1.19.0 or newer, the app also checks how old the radio\'s GPS fix is and shows the result next to this setting; a position more than 30 s old isn\'t used. Works with a connected companion; a repeater only ever reports its fixed configured position.',
            'loc-warn-gps':
                'Packets are being captured WITHOUT a position: the GPS in the connected radio is on, but it has no current fix — none since it was switched on, or the last one is more than 30 s old. The radio keeps reporting its last known position, which may be far from where it is now, so the app doesn\'t use it. Packets are stored and measured normally, but they will not appear on the 3D map. Give the radio a clear view of the sky and wait for a fix. If the radio stays in one place, or has no GPS after all, turn its GPS off ("gps off" in the companion console) — packets then get the fixed position it reports. If its GPS wakes up only now and then ("gps period"), "gps period 0" keeps it on all the time.',
            'loc-gps-ok':
                'The GPS in the connected radio has a current fix from this many satellites, so newly received packets get its position. Should the last fix get more than 30 s old, packets are stored without a position and a warning appears here instead. One thing the app can\'t check: another app may have made the radio update the position it reports only every few minutes (MeshCore Open does, by the "Update interval" on its Location page). Packets then get the position from the last update. With firmware v1.19.0, restarting the radio puts that right.',
            'loc-gps-fixed':
                'The GPS in the connected radio is switched off, or the radio has none — most boards answer the same in both cases. Packets get the position the radio reports: the one set in it, or the last one its GPS found. That is fine for a radio that stays in one place. If it moves, turn its GPS on ("gps on" in the companion console, or the GPS switch on the radio if it has one). If it moves and has no GPS, choose the position of this phone / browser instead.',
            'loc-gps-none':
                'The connected radio reports no GPS: it has none, or its firmware can\'t tell on this board. Packets get the position the radio reports, and the app can\'t check whether it is current.',
            'loc-gps-unknown':
                'The firmware in the connected radio is older than v1.19.0 and can\'t tell how old its GPS position is, so packets get whatever position it reports. A radio that loses its GPS signal keeps reporting the last position, and packets then end up in the wrong place on the 3D map. Update the radio\'s firmware to have the app check this.',
            'discover':
                'Sends an active DISCOVER_REQ broadcast — this is not passive listening, it injects traffic into the mesh. Nearby nodes with firmware ≥ v1.10 reply with their public key, name, GPS position, and the SNR they measured for your signal (uplink). Nodes don\'t answer when their owner has hidden them (adverts turned off, firmware v1.18.0+) or, on older firmware, when a repeater has "repeat off" — so a missing reply doesn\'t always mean the node is out of range. With a repeater connected over USB, the button instead asks the repeater to discover its own neighbours ("discover.neighbors") and then reads its neighbour table. Please don\'t press it more than once a minute.',
            'auto-reconnect':
                'When the connection to the device drops unexpectedly (out of range, device reset, cable unplugged), automatically retry the last device. In the Android app it keeps retrying (a fast burst, then once a minute) for as long as the background service is alive, and also retries the moment you switch Bluetooth back on or return to the app — so a link the phone dropped while backgrounded recovers on its own. Only a USB device that was unplugged needs you: Android asks each time whether the app may use it. In desktop Chrome/Edge it tries a few times, then raises the disconnect alarm. There it works for USB. For Bluetooth the browser wants you to pick the device each time, so the alarm comes right away, unless the experimental setting chrome://flags/#enable-web-bluetooth-new-permissions-backend is turned on. This option is hidden in a mobile browser, which never lets a page reconnect on its own.',
        };

        const tipEl = document.getElementById('helpTip');
        let _tipTarget = null;

        const showTip = (icon) => {
            const text = HELP[icon.dataset.help];
            if (!text || !tipEl) return;
            tipEl.textContent = text;
            tipEl.style.display = 'block';
            // #helpTip is position:absolute inside <body>, which may carry a
            // transform: scale() (text-size / desktop zoom — always ×1.3 on
            // desktop). That makes <body> the containing block, so convert the
            // icon's viewport rect into body-local (un-scaled) coordinates,
            // exactly like the chart infobox does. Using viewport
            // px directly here put the tip in the wrong place under the scale.
            // (In fullscreen it is in the map, which isn't scaled.)
            const full = document.fullscreenElement, box = full ?? document.body, at = box.getBoundingClientRect();
            const covered = full ? 0 : this._barHeight ?? 0;   // by the filter bar
            let scale = 1;
            const tr = getComputedStyle(box).transform;
            const m = tr && tr !== 'none' ? tr.match(/matrix\(([^)]+)\)/) : null;
            if (m) scale = parseFloat(m[1].split(',')[0]) || 1;
            const tipW = Math.min(260, box.clientWidth - 16);
            tipEl.style.maxWidth = `${tipW}px`;
            const r = icon.getBoundingClientRect();
            const tipH = tipEl.offsetHeight;
            const cx  = (r.left + r.width / 2 - at.left) / scale;
            const top = (r.top    - at.top) / scale;
            const bot = (r.bottom - at.top) / scale;
            let left = cx - tipW / 2;
            left = Math.max(8, Math.min(left, box.clientWidth - tipW - 8));
            tipEl.style.left = `${left}px`;
            // Float above the icon; flip below when there isn't room (the room
            // check is in rendered viewport px, hence tipH * scale).
            if (r.top - covered < tipH * scale + 12) {
                tipEl.style.top = `${full ? Math.max(8, Math.min(bot + 8, box.clientHeight - tipH - 8)) : Math.max(bot, (covered - at.top) / scale) + 8}px`;
                tipEl.style.transform = 'none';
            } else {
                tipEl.style.top = `${top - 8}px`;
                tipEl.style.transform = 'translateY(-100%)';
            }
            icon.classList.add('active');
        };

        const hideTip = () => {
            if (tipEl) tipEl.style.display = 'none';
            _tipTarget?.classList.remove('active');
            _tipTarget = null;
        };
        document.addEventListener('fullscreenchange', () => {
            hideTip();
            if (tipEl) (document.fullscreenElement ?? document.body).append(tipEl);
        });

        document.addEventListener('click', e => {
            const icon = e.target.closest('.help-icon');
            if (icon) {
                // Prevent the enclosing <label> from focusing its input
                e.preventDefault();
                e.stopPropagation();
                if (_tipTarget === icon) { hideTip(); return; }
                hideTip();
                _tipTarget = icon;
                showTip(icon);
                return;
            }
            if (_tipTarget) hideTip();
        });

        const helpModal = document.getElementById('helpModal');
        const openHelp = () => {
            this._helpReturnFocus = document.activeElement;
            helpModal?.classList.remove('hidden');
            helpModal?.querySelector('.help-modal')?.scrollTo(0, 0);
            // Move focus into the dialog so keyboard/screen-reader users land in
            // it (and Escape/close work), then restore it on close.
            document.getElementById('helpModalClose')?.focus();
        };
        const closeHelp = () => {
            helpModal?.classList.add('hidden');
            if (this._helpReturnFocus?.focus) this._helpReturnFocus.focus();
            this._helpReturnFocus = null;
        };
        document.getElementById('helpBtn')?.addEventListener('click', e => {
            e.stopPropagation();
            hideTip();
            openHelp();
        });
        document.getElementById('footerHelp')?.addEventListener('click', e => {
            e.preventDefault();
            e.stopPropagation();
            hideTip();
            openHelp();
        });
        document.getElementById('helpModalClose')?.addEventListener('click', e => {
            e.stopPropagation();
            closeHelp();
        });
        document.getElementById('helpModalCloseBottom')?.addEventListener('click', e => {
            e.stopPropagation();
            closeHelp();
        });
        helpModal?.addEventListener('click', e => {
            if (e.target === helpModal) closeHelp();
        });
        document.addEventListener('keydown', e => {
            if (e.key === 'Escape' && helpModal && !helpModal.classList.contains('hidden')) {
                closeHelp();
            }
        });

        // Android hardware Back button (called from the native host). Close the
        // topmost open overlay instead of leaving the app; return true when we
        // handled it so the native side knows not to background the app.
        window.__mcHandleBack = () => {
            for (const id of ['saveAlarm', 'disconnectAlarm']) {   // (the first is on top)
                if (document.getElementById(id).classList.contains('hidden')) continue;
                document.getElementById(id + 'Close').click();
                return true;
            }
            const wifiModal = document.getElementById('wifiModal');
            if (wifiModal && !wifiModal.classList.contains('hidden')) { this._closeWifiModal(); return true; }
            if (tipEl && tipEl.style.display === 'block') { hideTip(); return true; }
            if (helpModal && !helpModal.classList.contains('hidden')) { closeHelp(); return true; }
            const settings = document.getElementById('mapSettingsPanel');
            if (settings && !settings.classList.contains('hidden')) {
                settings.classList.add('hidden');
                return true;
            }
            return false;
        };
    }

    // --- Bluetooth connection ---

    // Why navigator.bluetooth is missing, and what helps. "Use Chrome or Edge"
    // is right on Windows, macOS and Android, but a dead end on two platforms:
    //  - iPhone/iPad: every regular browser there runs on Safari's engine, so
    //    Chrome and Edge lack the API too. (iPadOS Safari claims to be a Mac;
    //    its touch points give it away.)
    //  - Linux: Chrome has the API but keeps it behind a flag. Not said on an
    //    insecure page, where it is missing even with the flag on — the general
    //    text names the HTTPS requirement.
    _bluetoothUnavailableMessage() {
        const ua = navigator.userAgent || '';
        const ios = /iPhone|iPad|iPod/.test(ua)
            || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
        if (ios) {
            return 'Bluetooth is not available in this browser.\n\n'
                + 'On iPhone and iPad, regular browsers don\'t support Web Bluetooth. '
                + 'That includes Chrome and Edge, which use Safari\'s engine there. '
                + 'Please use Chrome or Edge on a computer, or the Android app.';
        }
        if (/Linux/.test(ua) && !/Android/.test(ua) && window.isSecureContext) {
            return 'Bluetooth is not available in this browser.\n\n'
                + 'On Linux, use Chrome and turn Web Bluetooth on first (it is off by default): '
                + 'open chrome://flags/#enable-web-bluetooth, choose Enabled and restart the browser.';
        }
        return 'Web Bluetooth API is not available.\n\nRequirements:\n• Chrome or Edge browser\n• Page must be served over HTTPS or localhost';
    }

    // The first step of every connection the user starts. It supersedes the
    // automatic reconnect, including the one still to come: after a restart,
    // when the page that has died was replaced, or on the next occasion (see
    // _maybeReconnect). That would connect while the user is choosing a device,
    // and then there would be two connections.
    _beginManualConnect() {
        this._recovering = false;
        this.conn.forgetDrop();
        this._cancelAutoReconnect();
        this._cancelRestart();
        this._resetConnectBtn();   // nothing is "Reconnecting…" any more
    }

    // Wait for what a connection needs before it can begin; that is mostly the
    // user, who is to pick a device from a list. Returns null if there is no use
    // for it any more: another connection is under way (the other buttons can
    // still be tapped just before the list opens), or the automatic reconnect
    // that it was for has been canceled.
    async _beforeConnect(answer, auto = false) {
        let got = null, error = null;
        try { got = await answer; } catch (e) { error = e; }
        if (auto ? !this.reconnect.active : this.device || this.serialPort || this._serialOpenToken) return null;
        if (error) throw error;
        this._closeWifiModal();   // this is what the user has decided on now
        return got;
    }

    async connectBluetooth() {
        this._beginManualConnect();
        if (!navigator.bluetooth) {
            alert(this._bluetoothUnavailableMessage());
            return;
        }
        try {
            this._beginConnectAttempt('ble');
            this.updateStatus('Scanning…', 'connecting');
            const device = await this._beforeConnect(navigator.bluetooth.requestDevice({
                filters: BLE_FILTERS,
                optionalServices: BLE_OPTIONAL_SERVICES,
            }));
            if (device) await this.connectToDevice(device);
        } catch (error) {
            this._handleConnectError(error, !!this.device);
        }
    }

    async quickConnect(deviceId, opts = {}) {
        const saved = this.getSavedDevices().find(d => d.id === deviceId);
        if (saved?.transport === 'serial') {
            return this.quickConnectSerial(saved, opts);
        }
        if (saved?.transport === 'wifi') {
            return this.quickConnectWifi(saved, opts);
        }

        // Try getDevices() for zero-friction reconnect (Chrome 85+, may need flag)
        if (navigator.bluetooth?.getDevices) {
            let device;
            try {
                const devices = await this._beforeConnect(navigator.bluetooth.getDevices(), opts.auto);
                if (!devices) return;
                device = devices.find(d => d.id === deviceId);
            } catch (e) {
                console.warn('getDevices failed:', e);
            }
            if (device) {
                try {
                    await this.connectToDevice(device);
                } catch (error) {
                    this._handleConnectError(error, !!this.device, opts.auto);
                }
                return;
            }
        }

        // requestDevice needs a user gesture, so an auto-reconnect can't use it
        // (it would throw a SecurityError and pop an alert on every attempt).
        if (opts.auto) return;

        // Fall back to requestDevice — use saved name as filter so picker pre-selects it
        const name = saved?.name;
        try {
            this._beginConnectAttempt('ble');
            this.updateStatus('Scanning…', 'connecting');
            const filters = (name && name !== 'Unknown') ? [{ name }] : BLE_FILTERS;
            const device = await this._beforeConnect(navigator.bluetooth.requestDevice({
                filters,
                optionalServices: BLE_OPTIONAL_SERVICES,
            }));
            if (device) await this.connectToDevice(device);
        } catch (error) {
            this._handleConnectError(error, !!this.device);
        }
    }

    async quickConnectSerial(saved, opts = {}) {
        if (!navigator.serial) {
            if (!opts.auto) alert('Web Serial API is not available.\n\nRequirements:\n• Chrome, Edge, or Opera (desktop)\n• Page must be served over HTTPS or localhost');
            return;
        }
        try {
            this._beginConnectAttempt('serial');
            this.updateStatus('Scanning…', 'connecting');

            // Look for an already-authorised port matching the saved vid/pid so
            // we can skip the picker entirely. Only match when we have a real
            // USB id — otherwise distinct ports would be indistinguishable.
            let port = null;
            if (saved.usbVendorId != null || saved.usbProductId != null) {
                try {
                    const ports = await this._beforeConnect(navigator.serial.getPorts(), opts.auto);
                    if (!ports) return;
                    port = ports.find(p => {
                        let info = {};
                        try { info = p.getInfo?.() || {}; } catch (e) {}
                        return info.usbVendorId === saved.usbVendorId
                            && info.usbProductId === saved.usbProductId;
                    }) || null;
                } catch (e) { console.warn('getPorts failed:', e); }
            }

            // No authorised match (first use on this machine, permission reset,
            // etc.) — fall back to the picker, exactly like the BLE path does.
            // The picker needs a user gesture, so skip it in auto-reconnect.
            if (!port) {
                if (opts.auto) { this._resetConnectBtn(); return this._askUsbAccess(saved); }
                port = await this._beforeConnect(navigator.serial.requestPort({ filters: [] }));
                if (!port) return;
            }
            this._setUsbAccessNeeded(false);

            await this.connectToSerialPort(port, opts);
        } catch (error) {
            this._handleConnectError(error, !!(this.serialPort || this.device), opts.auto);
        }
    }

    // Android allows an app to use a USB device only until it is unplugged. So
    // when the radio is plugged in again, the reconnect depends on the user:
    // have the system ask them, and call them if they aren't looking.
    async _askUsbAccess(saved) {
        const state = await navigator.serial.askAgain?.(saved.usbVendorId, saved.usbProductId);
        if (!this.reconnect.active) return;   // canceled meanwhile
        this._setUsbAccessNeeded(state === 'asked' || state === 'waiting');
        if (state === 'denied') { this._showDisconnectAlarm(); this.disconnect(); }
        if (state !== 'asked') return;
        this._setAlarmText('USB access needed', 'Your MeshCore device has been plugged in again. Unlock the screen and allow the app to use it, so that it can reconnect.');
        document.getElementById('disconnectAlarm')?.classList.remove('hidden');
        if (this.conn.lastDropWasSurprise) this._playDisconnectAlarm();   // (not after a restart by the user)
    }

    _setUsbAccessNeeded(needed) {
        if (this._usbAccessNeeded && !needed) this._hideDisconnectAlarm();
        this._usbAccessNeeded = needed;
    }

    // Shared handler for a failed connect attempt. `hasConnection` says whether a
    // transport actually came up (tear it down) or never did (just reset the
    // button). NotFoundError = user cancelled the picker; InvalidStateError = BT
    // off (already prompted natively) — neither warrants an alert.
    _handleConnectError(error, hasConnection, silent = false) {
        if (!silent && error.name !== 'NotFoundError' && error.name !== 'InvalidStateError') {
            alert('Connection error: ' + error.message);
        }
        if (hasConnection) this.onDisconnected();
        else this._resetConnectBtn();
    }

    _resetConnectBtn() {
        this.updateStatus('Disconnected', 'disconnected');
        this._setConnectIdle();
        this._stopCaptureServiceIfIdle();
    }

    // Idle state: every transport button offers to start a connection.
    _setConnectIdle() {
        this.connectBtn.textContent = 'Connect Bluetooth';
        this.connectBtn.disabled = false;
        this.connectBtn.onclick = () => this.connectBluetooth();
        this.connectBtn.classList.remove('hidden', 'btn-action');
        if (this.connectUsbBtn) {
            this.connectUsbBtn.textContent = 'Connect USB';
            this.connectUsbBtn.disabled = false;
            this.connectUsbBtn.onclick = () => this.connectUsb();
            this.connectUsbBtn.classList.remove('hidden', 'btn-action');
        }
        if (this.connectWifiBtn) {
            this.connectWifiBtn.textContent = 'Connect WiFi';
            this.connectWifiBtn.disabled = false;
            this.connectWifiBtn.onclick = () => this.connectWifi();
            this.connectWifiBtn.classList.remove('hidden', 'btn-action');
        }
    }

    // Start of a connection attempt: visually mark ONLY the chosen transport's
    // button (it goes disabled/greyed while scanning), leaving the other
    // transports' buttons untouched — normal colour, sub-labels still showing.
    // The modal device picker blocks page interaction, so there's no need to
    // disable the others to prevent a parallel attempt.
    _beginConnectAttempt(kind) {
        const btns = { ble: this.connectBtn, serial: this.connectUsbBtn, wifi: this.connectWifiBtn };
        if (btns[kind]) btns[kind].disabled = true;
    }

    // Make one transport's button the active Cancel/Disconnect control and hide
    // the others so a second connection can't be started during one attempt.
    _setActiveTransportBtn(kind, label, onClick) {
        const btns = { ble: this.connectBtn, serial: this.connectUsbBtn, wifi: this.connectWifiBtn };
        const active = btns[kind];
        // btn-action marks the button as showing Cancel/Disconnect (not a
        // "Connect …" label), which hides its companion/repeater sub-label.
        if (active) { active.textContent = label; active.disabled = false; active.onclick = onClick; active.classList.remove('hidden'); active.classList.add('btn-action'); }
        for (const k of Object.keys(btns)) {
            if (k === kind) continue;
            const b = btns[k];
            if (b) { b.disabled = true; b.classList.add('hidden'); b.classList.remove('btn-action'); }
        }
    }

    // A BLE attempt the user cancelled (or that a newer connection replaced)
    // may still reject — a write or notification setup failing because its
    // link was dropped. That error belongs to a dead attempt: surfacing it
    // would alert and tear down the live connection.
    async connectToDevice(device) {
        // This attempt is over once the app's device is no longer THIS one —
        // cancelled (null) or replaced by another connection (e.g. a USB/WiFi
        // connect after a cancel) — or when a newer attempt on the same device
        // has begun: after Cancel a slow connect may still complete, and with
        // both carrying on, everything would be sent and received twice.
        const attempt = this._bleAttempt = {};
        const gone = () => this.device !== device || this._bleAttempt !== attempt;
        try { return await this._connectToDeviceInner(device, gone); }
        catch (e) { if (gone()) return; throw e; }
    }

    async _connectToDeviceInner(device, gone) {
        this._setActiveTransportBtn('ble', 'Cancel', () => this.disconnect());
        this.updateStatus('Connecting…', 'connecting');
        this.conn.beginAttempt('ble');   // BLE is always the companion protocol
        this.device = device;
        // An attempt that is over closes its link — unless that is in use by a
        // newer attempt on the same device.
        const abandon = () => { if (this.device !== device) { try { device.gatt.disconnect(); } catch (_) {} } };

        let server, service;
        for (let attempt = 1; attempt <= 3; attempt++) {
            if (gone()) return;
            server = null;      // per attempt — the "no NUS service" message relies on it
            try {
                server = await device.gatt.connect();
                if (gone()) { abandon(); return; }
                service = await server.getPrimaryService(NUS_SERVICE);
                break;
            } catch (e) {
                if (gone()) { abandon(); return; }
                // BT off (native InvalidStateError) won't recover by retrying —
                // it already prompted; surface it to the caller immediately.
                if (e.name === 'InvalidStateError') throw e;
                if (attempt === 3) {
                    // NotFoundError here = the device has no NUS service (not a
                    // MeshCore companion). That name is also "picker cancelled",
                    // which is shown silently — give it a message of its own.
                    if (e.name === 'NotFoundError' && server) {
                        throw new Error('This Bluetooth device has no MeshCore service (Nordic UART). Is it a MeshCore companion radio?');
                    }
                    throw e;
                }
                await new Promise(r => setTimeout(r, attempt * 500));
            }
        }

        // Register the disconnect listener AFTER gatt.connect() so that any
        // lingering gattserverdisconnected event from the previous session
        // doesn't fire onDisconnected() and abort our new connection setup.
        if (gone()) return;
        this._onGattDisconnected = () => this.onDisconnected();
        device.addEventListener('gattserverdisconnected', this._onGattDisconnected);

        if (gone()) return;
        const rxCharacteristic = await service.getCharacteristic(NUS_RX);
        if (gone()) return;
        const txCharacteristic = await service.getCharacteristic(NUS_TX);
        if (gone()) return;
        this.bleRxCharacteristic = rxCharacteristic;
        this._bleWriteChain = null;
        // An ESP32 and a Pico W offer only writes with response. The other kind
        // they ignore — the Pico W always, the ESP32 as long as we aren't
        // paired, whereas its refusal of a write with response is what makes
        // the phone or computer ask for the PIN.
        this._bleAck = rxCharacteristic.properties?.writeWithoutResponse === false;
        // Noted before subscribing: cancelled halfway, the subscription may still
        // come about, with nobody listening.
        let holders = this._bleSubscribers.get(device.id);
        if (!holders) this._bleSubscribers.set(device.id, holders = new Set());
        holders.add(txCharacteristic);
        // Subscribe, and never unsubscribe — neither here "to start clean" nor
        // when disconnecting. An nRF52 radio stores a change of the
        // subscription in its settings file system; if it is saving contacts
        // at that very moment, firmware up to v1.19.0 can lose its settings
        // (name, key, radio parameters — seen on a T1000-E). A subscription
        // that simply stays on changes nothing, so nothing gets written.
        try { await txCharacteristic.startNotifications(); }
        catch (e) {
            // The first operation that needs a paired device is the one that
            // starts pairing, and it may fail even though the pairing then
            // succeeds — so it gets a second try. (It used to be the
            // stopNotifications() here, whose errors we ignored.)
            if (gone()) return;
            await txCharacteristic.startNotifications();
        }
        if (gone()) return;
        const heard = this._bleListen(holders);

        const say = t => { const p = this.emptyState?.querySelector('p'); if (p) p.textContent = t; };
        const silence = setTimeout(() => {
            if (gone()) return;
            // Perhaps this is no MeshCore radio: the list offers any device with
            // this Bluetooth service. Or our greeting is waiting for the PIN.
            this.updateStatus('Connected, no answer yet', 'connecting');
            say('Connected, but the device doesn\'t answer yet. If you are asked for a PIN, enter the radio\'s. If nothing happens, it may not be a MeshCore companion radio.');
        }, BLE_SILENCE_MS);
        for (let first = true; !await this._bleHello(); first = false) {
            if (gone()) return;
            // Perhaps this radio, too, ignores what we send without wanting an
            // acknowledgement.
            this._bleAck = true;
            // Or the browser is holding on to a dead subscription from an
            // earlier session (the reason we used to reset it on every connect).
            if (!first || heard()) continue;
            try { await txCharacteristic.stopNotifications(); } catch (e) {}
            if (gone()) return;
            await txCharacteristic.startNotifications();
            if (gone()) return;
        }
        clearTimeout(silence);
        if (gone()) return;
        await new Promise(r => setTimeout(r, 300));
        if (gone()) return;
        // Ask for the battery level before the contact dump starts — the device
        // only ever reports it on request (see sendBatteryQuery), and injecting
        // commands mid-dump can stall the contact stream.
        await this.sendBatteryQuery();
        if (gone()) return;
        await this._checkGpsFirst();
        if (gone()) return;
        await this.sendGetContacts();
        // A drop (or user cancel) during any of the awaits above already ran
        // onDisconnected() and reset the UI — bail before we clobber it with a
        // stale "Connected" state that no live link backs.
        if (gone()) return;

        this._startBatteryPoll();
        this._setConnectedDeviceName(this.saveDevice(device));
        // Upgrade the (possibly stale) cached name to the live GAP name if the
        // device was renamed since it was saved — fire-and-forget.
        this._refreshBleName(device, server);

        this.updateStatus('Connected (companion)', 'connected');
        this._setActiveTransportBtn('ble', 'Disconnect', () => this.disconnect());
        this._finaliseConnection();
        say('Connected. Waiting for first RX log…');
        this._startConnectionMonitor();
    }

    // The last step of connecting, whatever the transport. From here on packets
    // are collected, and a drop we didn't initiate is a surprise disconnect that
    // raises the alarm.
    _finaliseConnection() {
        // (an automatic reconnect doesn't undo the user's Stop)
        this._collecting = !(this.reconnect.active && this._stoppedByUser);
        this.conn.finalise();
        this._watchSilence();
        this._usbAccessNeeded = false;
        this._stopPairingWatch(); this._hideDisconnectAlarm();
        this._updateSoundHighlight();
        this._updatePauseBtn();
        this._rememberCapture();
        this._dbHeartbeat();
        // Ask the browser not to delete the captures when space gets short.
        // Chrome decides by itself, others may ask the user; a WebView refuses.
        if (!window.__MESHCORE_NATIVE__) navigator.storage?.persist?.().catch(() => {});
    }

    // Note down what is being captured, for a page that takes over from this one
    // (see _resumeCapture).
    _rememberCapture() {
        this._stoppedByUser = !this._collecting;
        if (window.__MESHCORE_NATIVE__) Store.set('capture', JSON.stringify({
            device: this._lastConnectedId, stopped: this._stoppedByUser, neighbors: [...this._neighborSeen] }));
    }

    _forgetCapture() { if (window.__MESHCORE_NATIVE__) Store.set('capture', 'null'); }

    // The page has died, for lack of memory perhaps, and the Android app has put
    // this one in its place (see recreateWebView in MainActivity.kt). A radio
    // was disconnected thereby, but the service that keeps the app running for a
    // capture goes on. So behave as if the connection had been lost just now:
    // get it back, or raise the alarm. If the page keeps dying, only the latter.
    _resumeCapture(keepsDying) {
        const was = Store.json('capture', null);
        if (was?.device && !keepsDying) {
            this._lastConnectedId = was.device;
            this._stoppedByUser = was.stopped;
            this._neighborSeen = new Map(was.neighbors);
            this.conn.finalise();
            this.onDisconnected();
            return;
        }
        if (was?.device) this._giveUpReconnect();
        else this._stopCaptureServiceIfIdle();
    }

    // Receive the radio's frames, until _bleUnlisten() is called. Returns a
    // function that tells whether any have come.
    //
    // Chrome hands them to the characteristic object that made the
    // subscription. On Linux it keeps a paired radio's subscription when the
    // connection ends, so after reconnecting the frames still go to an object
    // from an earlier connection, and the new one never gets any. Hence we
    // remember the objects that may have the subscription (`holders`; that
    // also keeps them from being garbage-collected) and listen on all of them.
    _bleListen(holders) {
        this._bleUnlisten?.();   // an attempt that this one replaces may be listening already
        const on = [...holders];
        let heard = false;
        const onData = e => {
            heard = true;
            // Now we know which one has it.
            if (holders.size > 1 || !holders.has(e.target)) { holders.clear(); holders.add(e.target); }
            this.handleData(e);
        };
        for (const ch of on) ch.addEventListener('characteristicvaluechanged', onData);
        this._bleUnlisten = () => {
            this._bleUnlisten = null;
            for (const ch of on) ch.removeEventListener('characteristicvaluechanged', onData);
        };
        return () => heard;
    }

    // Say hello (APP_START) and wait for the reply (SELF_INFO): true when it
    // comes, false when it doesn't within BLE_SILENCE_MS or the connection ends.
    // No other frame will do: a radio reports the packets it hears even when
    // our commands don't reach it.
    async _bleHello() {
        let done, timer;
        const answered = new Promise(resolve => { done = resolve; });
        this._bleHelloDone = done;
        try {
            // With acknowledgement, this waits until the user has entered the
            // PIN, and it may fail for taking too long — so just try again then.
            try { await this.sendAppStart(); } catch (e) { if (!this._bleAck) throw e; }
            timer = setTimeout(() => done(false), BLE_SILENCE_MS);
            return await answered;
        } finally {
            clearTimeout(timer);
            if (this._bleHelloDone === done) this._bleHelloDone = null;   // a newer attempt may have its own
        }
    }

    _startConnectionMonitor() {
        clearTimeout(this._monitorDelay);
        clearInterval(this._connectionMonitor);
        // Serial disconnects are detected by the read loop / port 'disconnect'
        // event, not by polling gatt.connected — skip the monitor for serial.
        if (this.conn.transportKind === 'serial') return;
        // Delay first check: gatt.connected can be transiently false during GATT setup
        this._monitorDelay = setTimeout(() => {
            this._monitorDelay = null;
            this._connectionMonitor = setInterval(() => {
                if (this.device && this.device.gatt?.connected === false) {
                    this.onDisconnected();
                }
            }, 3000);
        }, 5000);
    }

    // --- USB / Web Serial connection ---

    async connectUsb() {
        this._beginManualConnect();
        if (!navigator.serial) {
            alert('Web Serial API is not available.\n\nRequirements:\n• Chrome, Edge, or Opera (desktop)\n• Page must be served over HTTPS or localhost');
            return;
        }
        try {
            this._beginConnectAttempt('serial');
            this.updateStatus('Scanning…', 'connecting');
            // No filters — MeshCore companions appear behind many USB-serial
            // bridges (CP210x, CH340, native USB CDC), so we let the user pick.
            const port = await this._beforeConnect(navigator.serial.requestPort({ filters: [] }));
            if (port) await this.connectToSerialPort(port);
        } catch (error) {
            this._handleConnectError(error, !!(this.serialPort || this.device));
        }
    }

    async connectWifi() {
        this._beginManualConnect();
        // Raw TCP can't be opened from a browser; only the native Android host
        // can. Off-app, explain why and where it works (the button is shown
        // everywhere by request).
        if (!window.__MESHCORE_NATIVE__ || typeof window.__mcMakeWifiPort !== 'function') {
            // Flash the WiFi button as the pressed/active one while the
            // explanatory message is up, then restore it — same feedback as
            // BLE/USB get, even though WiFi can't actually connect in a browser.
            this._beginConnectAttempt('wifi');
            // Let the browser paint the pressed state before the blocking alert.
            await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
            alert('WiFi connection isn’t available in the browser.\n\n'
                + 'A MeshCore companion in a WiFi network speaks raw TCP, and browsers can’t open raw TCP '
                + 'sockets — so connecting over WiFi only works in the Android app, which opens the socket '
                + 'natively.\n\n'
                + 'Here in the browser, use Bluetooth or USB instead.\n\n'
                + 'Note: repeaters have no WiFi (and no Bluetooth) — they connect over USB only.');
            if (this.connectWifiBtn) this.connectWifiBtn.disabled = false;
            return;
        }
        this._openWifiModal();
    }

    _initWifiModal() {
        const modal = document.getElementById('wifiModal');
        if (!modal) return;
        const close = () => this._closeWifiModal();
        document.getElementById('wifiModalClose')?.addEventListener('click', close);
        document.getElementById('wifiModalCancel')?.addEventListener('click', close);
        modal.addEventListener('click', e => { if (e.target === modal) close(); });
        document.getElementById('wifiModalConnect')?.addEventListener('click', () => this._submitWifiModal());
        for (const id of ['wifiHostInput', 'wifiPortInput']) {
            document.getElementById(id)?.addEventListener('keydown', e => {
                if (e.key === 'Enter') { e.preventDefault(); this._submitWifiModal(); }
            });
        }
    }

    // Offers the radios that can be found in the network, and takes the address
    // of any other. (No field gets the focus: the keyboard would cover the list.)
    _openWifiModal() {
        const modal = document.getElementById('wifiModal');
        if (!modal) return;
        const hostEl = document.getElementById('wifiHostInput');
        const portEl = document.getElementById('wifiPortInput');
        const errEl  = document.getElementById('wifiModalError');
        if (hostEl) hostEl.value = Store.get('wifiHost', '');
        if (portEl) portEl.value = Store.get('wifiPort', '5000');
        if (errEl)  { errEl.textContent = ''; errEl.classList.add('hidden'); }

        this._stopFinding?.();
        const list = document.getElementById('wifiFound'), note = document.getElementById('wifiFoundNote');
        const found = this._wifiFound = new Map();   // address → service
        list.textContent = '';
        note.textContent = 'Looking for radios in this network…';
        const nobody = setTimeout(() => {
            note.textContent = 'No radio has answered yet. So far only the Heltec V4 with an OLED display and firmware v1.19.0 or newer does, '
                + 'if it is in the same network as this phone.';
        }, 5000);
        const stop = this._findRadios(radio => {
            const at = `${radio.host}:${radio.port}`;
            if (found.has(at)) return;   // it answers every few seconds
            found.set(at, radio.service);
            clearTimeout(nobody);
            note.textContent = 'Found in this network. Tap to connect.';
            const btn = document.createElement('button'), name = document.createElement('b'), about = document.createElement('span');
            btn.className = 'wifi-radio';
            name.textContent = radio.name;
            about.textContent = [at, radio.firmware.split('-')[0]].filter(Boolean).join(' · ');
            btn.append(name, about);
            btn.addEventListener('click', () => this._connectWifiAt(radio.host, radio.port, radio.service));
            list.append(btn);
        });
        this._stopFinding = () => { clearTimeout(nobody); stop(); this._stopFinding = null; };
        modal.classList.remove('hidden');
    }

    _closeWifiModal() {
        this._stopFinding?.();
        document.getElementById('wifiModal')?.classList.add('hidden');
    }

    // Ask the network for radios until the returned function is called, over and
    // over: a question or an answer may get lost, and a radio that has just been
    // switched on takes a while to get into the network. onRadio gets every
    // answer (see radio-finder.js).
    _findRadios(onRadio) {
        const ask = () => window.__mcAskNetwork?.(RADIO_QUESTION);
        const hear = e => { for (const radio of radiosIn(e.detail.packet, e.detail.from)) onRadio(radio); };
        window.addEventListener('mc-network-answer', hear);
        const first = [0, 700].map(ms => setTimeout(ask, ms)), again = setInterval(ask, 3000);
        return () => {
            window.removeEventListener('mc-network-answer', hear);
            first.forEach(clearTimeout);
            clearInterval(again);
        };
    }

    // Where a saved radio is now: it may have got another address since then, as
    // happens in the network of a phone's own hotspot. If it doesn't answer, try
    // the old one. Who answers from there is taken for that radio, given a new
    // name, unless it is another one of the saved radios (`taken`: its name).
    _locateRadio(saved) {
        const known = this.getSavedDevices().map(d => d.service);
        return new Promise(resolve => {
            let there = saved;
            const done = radio => { clearTimeout(late); stop(); resolve(radio); };
            const late = setTimeout(() => done(there), 1500);
            const stop = this._findRadios(radio => {
                if (radio.service === saved.service) done(radio);
                else if (radio.host === saved.host && radio.port === saved.port)
                    there = known.includes(radio.service) ? { taken: radio.name } : radio;
            });
        });
    }

    _submitWifiModal() {
        const host = (document.getElementById('wifiHostInput')?.value || '').trim();
        const port = parseInt(document.getElementById('wifiPortInput')?.value, 10);
        const errEl = document.getElementById('wifiModalError');
        const fail = (msg) => { if (errEl) { errEl.textContent = msg; errEl.classList.remove('hidden'); } };
        if (!host || !/^[0-9a-zA-Z.\-]+$/.test(host)) { fail('Enter a valid IP address or hostname.'); return; }
        if (!(port >= 1 && port <= 65535)) { fail('Enter a port between 1 and 65535.'); return; }
        this._connectWifiAt(host, port, this._wifiFound?.get(`${host}:${port}`));
    }

    // `service`: what the radio is called in the network, if it was found there.
    _connectWifiAt(host, port, service) {
        Store.set('wifiHost', host);
        Store.set('wifiPort', String(port));
        this._closeWifiModal();
        this._doWifiConnect(host, port, {}, { service });
    }

    // Open a WiFi/TCP companion at host:port. Shared by the connect form and by
    // quick-reconnect of a saved WiFi device. `about`: see saveSerialPort.
    async _doWifiConnect(host, port, opts, about) {
        try {
            this._beginConnectAttempt('wifi');
            this.updateStatus('Connecting…', 'connecting');
            const port_ = window.__mcMakeWifiPort(host, port, about);
            await this.connectToSerialPort(port_, opts);
        } catch (error) {
            if (!opts.auto) alert('WiFi connection failed: ' + (error.message || error));
            if (this.serialPort || this.device) this.onDisconnected();
            else this._resetConnectBtn();
        }
    }

    async quickConnectWifi(saved, opts = {}) {
        if (!window.__MESHCORE_NATIVE__ || typeof window.__mcMakeWifiPort !== 'function') {
            if (!opts.auto) alert('This is a saved WiFi device — WiFi connection only works in the Android app.');
            return;
        }
        let at = saved;
        if (saved.service) {
            this._setActiveTransportBtn('wifi', 'Cancel', () => this.disconnect());
            this.updateStatus('Connecting…', 'connecting');
            const token = this._serialOpenToken = {};   // see connectToSerialPort
            at = await this._locateRadio(saved);
            if (this._serialOpenToken !== token) return;   // canceled
            this._serialOpenToken = null;
            if (at.taken) {
                if (!opts.auto) alert(`${saved.nodeName ?? 'This radio'} doesn't answer, and ${at.taken} has its address now.`);
                this._resetConnectBtn();
                return;
            }
        }
        await this._doWifiConnect(at.host, at.port, opts, { service: at.service, savedAs: saved.id });
    }

    // opts.auto: an auto-reconnect attempt — no blocking alert() when the
    // device doesn't answer (it may still be booting, e.g. after a restart);
    // the reconnect cycle just tries again.
    async connectToSerialPort(port, opts = {}) {
        // A WiFi/TCP companion is a serial-like port (same frame protocol) but
        // surfaced through the native host; track which so the right button acts
        // as Cancel/Disconnect and so we can tailor messaging.
        let isWifi = false;
        try { isWifi = !!port.getInfo?.().wifi; } catch (e) {}
        this._serialBtnKind = isWifi ? 'wifi' : 'serial';

        this._setActiveTransportBtn(this._serialBtnKind, 'Cancel', () => this.disconnect());
        this.updateStatus('Connecting…', 'connecting');

        // The open can take a while (WiFi TCP connect up to ~8 s, a USB
        // permission dialog on Android). A Cancel meanwhile is recorded by
        // dropping the token (see disconnect); the port that opens afterwards
        // is closed again instead of carrying on to "Connected".
        const openToken = {};
        this._serialOpenToken = openToken;
        try {
            await port.open({ baudRate: 115200 });
        } catch (e) {
            if (this._serialOpenToken !== openToken) return;     // cancelled — the failure is moot
            this._serialOpenToken = null;
            throw e;
        }
        if (this._serialOpenToken !== openToken) {
            try { await port.close(); } catch (_) {}
            return;
        }
        this._serialOpenToken = null;

        this.conn.beginAttempt('serial');  // mode unknown until detection completes
        this.serialPort = port;
        // A lightweight stand-in for the BLE device object so that the many
        // `this.device` "are we connected?" guards across the app keep working.
        this.device = { kind: 'serial' };
        this._serialReadBuffer = new Uint8Array(0);
        this._serialTextBuffer = '';
        this._serialClosing = false;
        this._sawCompanionFrame = false;
        this.serialReader = port.readable.getReader();

        // Physical unplug fires a 'disconnect' event on the port.
        this._onSerialDisconnect = () => this.onDisconnected();
        port.addEventListener('disconnect', this._onSerialDisconnect);

        this._startSerialReadLoop(port);

        // --- Device-type detection (three-way) ---
        // 1) Companion: answers our binary frames with 0x3e (radio→app) replies.
        //    APP_START alone may not self-reply, so we also send a contacts
        //    request, which a companion always answers.
        // 2) Repeater: speaks a plain-text CLI — it answers 'ver' with a "  -> "
        //    reply. (A companion radio usually speaks the companion protocol only
        //    over Bluetooth, so a companion plugged in by USB answers neither and
        //    must be reported as an error, not a fake connection.)
        this.updateStatus('Detecting device…', 'connecting');

        // Phase 1 — companion probe.
        await this.sendAppStart();
        await new Promise(r => setTimeout(r, 200));
        if (this.serialPort === port && !this._sawCompanionFrame) {
            try { await this._sendFrame(new Uint8Array([0x04])); } catch (e) {}  // CMD_GET_CONTACTS
        }
        for (let i = 0; i < 14 && !this._sawCompanionFrame && this.serialPort === port; i++) {
            await new Promise(r => setTimeout(r, 100));
        }
        if (this.serialPort !== port) return;   // disconnected mid-detection
        if (this._sawCompanionFrame) { await this._finishCompanionConnect(port); return; }

        // WiFi only ever reaches a companion (repeaters have no WiFi), and the
        // text CLI probe below is meaningless over TCP — so stop here with a
        // WiFi-specific message rather than falling through to the repeater path.
        if (isWifi) {
            this.updateStatus('No MeshCore companion found', 'disconnected');
            if (!opts.auto) alert('No MeshCore companion answered at that WiFi address.\n\n'
                + 'Check that:\n'
                + '• the IP and port are correct,\n'
                + '• the device there is a MeshCore companion,\n'
                + '• your phone is on the same WiFi network.');
            this.onDisconnected();
            return;
        }

        // Phase 2 — repeater probe over the text CLI.
        this.conn.setMode('repeater');   // route the read loop to the text parser
        this._serialReadBuffer = new Uint8Array(0);
        this._serialTextBuffer = '';
        this._sawRepeaterReply = false;
        this._logRead = [];
        this._logAt = 0;
        await this._serialWriteText('\r\n');
        await new Promise(r => setTimeout(r, 150));
        await this._serialWriteText('ver\r\n');
        for (let i = 0; i < 14 && !this._sawRepeaterReply && this.serialPort === port; i++) {
            await new Promise(r => setTimeout(r, 100));
        }
        if (this.serialPort !== port) return;

        if (this._sawRepeaterReply) {
            await this._finishRepeaterConnect(port);
        } else {
            // Phase 3 — neither protocol answered.
            this.updateStatus('Unsupported device', 'disconnected');
            if (!opts.auto) alert('This USB serial device didn\'t respond as a MeshCore companion or repeater.\n\n'
                + 'Note: connecting a companion radio over USB usually requires a special USB firmware build. '
                + 'Some companion devices do have this firmware, so if yours does, it should work here. '
                + 'Standard companion radios connect via Bluetooth. '
                + 'USB is also supported for MeshCore repeaters. If yours has power saving on, it may be asleep: '
                + 'restart it and connect within two minutes.');
            this.onDisconnected();
        }
    }

    // A link can be up with nobody at the other end. A WiFi (TCP) link to a
    // radio that lost power or went out of range isn't closed by anyone for
    // about 15 minutes, until the kernel gives up retransmitting. And a radio
    // whose firmware hangs may keep its Bluetooth or USB link (on an nRF52 they
    // are served independently). The app would go on showing "Connected" and
    // capture nothing.
    //
    // Whatever we are connected to answers at least one question every 10 s: a
    // companion the noise-floor poll (with stats, or ERR on old firmware), a
    // repeater its console commands. So look every 10 s whether anything has
    // come. After 9 looks in vain, treat it as an unexpected drop (alarm /
    // auto-reconnect), but before that say hello again: any companion answers
    // that, or it wouldn't have got as far as "Connected".
    //
    // Looks are counted rather than time measured, because a page that is held
    // up doesn't ask either: by a dialog, or in a hidden browser tab, where
    // timers run once a minute.
    //
    // An ESP32 repeater with power saving on sleeps between the packets and
    // answers nothing then, for as long as the mesh is quiet. So a repeater is
    // only given up when we know that its power saving is off.
    _watchSilence() {
        clearInterval(this._silenceWatch);
        let silent = 0;
        this._heard = true;
        this._silenceWatch = setInterval(() => {
            silent = this._heard ? 0 : silent + 1;
            this._heard = false;
            if (silent >= 9 && (this.conn.mode !== 'repeater' || this._naps === false)) {
                console.warn('Nothing has come from the device for 90 s — treating the link as dropped');
                this.onDisconnected();
            } else if (silent >= 4 && this.conn.mode === 'companion') {
                this.sendAppStart().catch(() => {});
            }
        }, 10000);
    }

    // Finalise a companion (binary frame protocol) serial connection.
    async _finishCompanionConnect(port) {
        this.conn.setMode('companion');
        // Battery first (a one-frame request/reply), then the contact dump —
        // injecting commands mid-dump can stall the contact stream.
        await this.sendBatteryQuery();
        if (this.serialPort !== port) return;
        await this._checkGpsFirst();
        if (this.serialPort !== port) return;
        await this.sendGetContacts();
        // A drop during the await above swaps serialPort out (onDisconnected) —
        // don't finalise a "Connected" state the live port no longer backs.
        if (this.serialPort !== port) return;
        this._startBatteryPoll();
        this._setConnectedDeviceName(this.saveSerialPort(port));
        this.updateStatus('Connected (companion)', 'connected');
        this._onCompanionReady();
        this._setActiveTransportBtn(this._serialBtnKind || 'serial', 'Disconnect', () => this.disconnect());
        this._finaliseConnection();
        if (this.emptyState) {
            const p = this.emptyState.querySelector('p');
            if (p) p.textContent = 'Connected. Waiting for first RX log…';
        }
        // Start the 1 Hz device-position poll if the marker or the "MeshCore
        // device" packet-position source wants it. Over BLE the SELF_INFO reply
        // does this, but on serial/WiFi the only SELF_INFO arrives during
        // detection, while the mode is still null — so without this the position
        // was read once at connect and never refreshed (every packet geotagged at
        // the connect-time spot, the marker frozen).
        this._updateDeviceLocationRefresh();
    }

    // Finalise a repeater (text CLI) serial connection: switch serial parsing to
    // line mode, flush the binary probe junk out of the repeater's command
    // buffer, then start packet logging.
    async _finishRepeaterConnect(port) {
        this.conn.setMode('repeater');
        // From here the stream is text; drop whatever the frame detector held.
        this._serialReadBuffer = new Uint8Array(0);
        this._serialTextBuffer = '';
        // A leading newline terminates the leftover APP_START bytes sitting in
        // the repeater's CLI buffer (run as one bogus command, harmlessly), so
        // the following 'log start' parses cleanly.
        await this._serialWriteText('\r\n');
        await new Promise(r => setTimeout(r, 150));
        if (this.serialPort !== port) return;
        this._logStopped = false;
        this._naps = null;
        if (!this._sawRepeaterRaw) {        // (else it is a logging build, see _handleRepeaterRaw)
            await this._cli('log start');   // enable packet logging to file
            await this._cli('log erase');   // drop stale backlog; we timestamp at reception
        }
        // A drop during the command burst above swaps serialPort out — bail
        // before we finalise a "Connected" state the live port no longer backs.
        if (this.serialPort !== port) return;

        // After an automatic reconnect it is the same repeater, and most of its
        // table is what we have read before — perhaps elsewhere on our way.
        if (!this.reconnect.active) this._neighborSeen = new Map();
        this._pendingRaw = [];
        this._startRepeaterPolling();
        // Read the repeater's own configured position once, a moment after the
        // connect-time command burst settles (the CLI serialises writes loosely).
        setTimeout(() => { if (this.conn.mode === 'repeater') this._queryRepeaterLocation(); }, 600);

        this._setConnectedDeviceName(this.saveSerialPort(port));
        this.updateStatus('Connected (repeater)', 'connected');
        this._showRepeaterConsole(true);
        this._setActiveTransportBtn('serial', 'Disconnect', () => this.disconnect());   // repeaters are USB-only
        this._finaliseConnection();
        if (this.emptyState) {
            const p = this.emptyState.querySelector('p');
            if (p) p.textContent = 'Connected to a repeater. Waiting for RX log lines…';
        }
    }

    // Serialise ALL serial-port writes — text CLI commands and binary frames —
    // through one chain: getWriter() throws while a previous write still holds
    // the lock, so two coincident commands (the neighbours + log polls on the
    // same 5 s tick, or the position/battery polls racing a contacts-watchdog
    // retry) would otherwise silently drop one. The chain itself never breaks
    // on error, but the returned promise still rejects to THIS write's caller.
    _serialWriteBytes(bytes) {
        const prev = this._serialWriteChain ?? Promise.resolve();
        // The port this write was meant for — a write still queued when that
        // connection ends must not land on the next one.
        const target = this.serialPort;
        const p = prev.then(async () => {
            const port = this.serialPort;
            if (!port || port !== target) return;
            const writer = port.writable.getWriter();
            try { await writer.write(bytes); }
            finally { try { writer.releaseLock(); } catch (e) {} }
        });
        this._serialWriteChain = p.catch(() => {});
        return p;
    }

    // Write plain text to the serial port (repeater CLI commands).
    async _serialWriteText(text) {
        if (!this.serialPort) return;
        return this._serialWriteBytes(new TextEncoder().encode(text));
    }

    // Give a repeater a command. One at a time: the next goes out when it has
    // answered this one ("  -> …"), or when nothing has come for half a second.
    // Room servers, and repeaters with firmware older than v1.10, take commands
    // that arrive together for a single one. The promise is settled at that
    // moment, too. `sent` is called when the command goes out.
    _cli(command, sent) {
        const port = this.serialPort;
        const answered = (this._cliTurn ?? Promise.resolve()).then(() => new Promise((resolve, reject) => {
            if (!port || this.serialPort !== port) { resolve(); return; }
            this._cliNow = command;
            sent?.();
            let timer;
            const heard = this._cliHeard = (answer = false) => {
                clearTimeout(timer);
                if (this._cliHeard !== heard) return;
                if (!answer) { timer = setTimeout(heard, 500, true); return; }
                this._cliHeard = null;
                resolve();
            };
            this._serialWriteText(command + '\r\n').then(() => heard(), e => { reject(e); heard(true); });
        }));
        this._cliTurn = answered.catch(() => {});
        return answered;
    }

    async _startSerialReadLoop(port) {
        try {
            while (this.serialPort === port) {
                const { value, done } = await this.serialReader.read();
                if (done) break;
                if (value && value.length) this._onSerialBytes(value);
            }
        } catch (e) {
            // TypeError is expected when the reader lock is released on disconnect.
            if (!this._serialClosing && !(e instanceof TypeError)) {
                console.warn('Serial read error:', e);
            }
        }
        // Read loop ended unexpectedly (cable pulled / device reset) — tear down.
        if (this.serialPort === port && !this._serialClosing) this.onDisconnected();
    }

    // Reassemble length-prefixed serial frames from a (possibly partial) byte
    // chunk. Frame = [type, lenLSB, lenMSB, ...payload]; type 0x3e ('>') is
    // radio→app, 0x3c ('<') is app→radio. Unknown leading bytes are skipped to
    // resynchronise after any corruption.
    _onSerialBytes(chunk) {
        this._heard = true;   // (see _watchSilence)
        // Repeater links speak text, not binary frames.
        if (this.conn.mode === 'repeater') { this._onSerialText(chunk); return; }
        if (this._serialReadBuffer.length) {
            const merged = new Uint8Array(this._serialReadBuffer.length + chunk.length);
            merged.set(this._serialReadBuffer, 0);
            merged.set(chunk, this._serialReadBuffer.length);
            this._serialReadBuffer = merged;
        } else {
            this._serialReadBuffer = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        }

        const { frames, rest } = extractFrames(this._serialReadBuffer);
        this._serialReadBuffer = rest;
        for (const { type, payload } of frames) {
            // Only 0x3e (radio→app) frames come from a companion. 0x3c (app→radio)
            // seen on the read side is a repeater echoing our probe back — ignore
            // it, and use a genuine 0x3e frame as proof this is a companion.
            if (type === 0x3e) {
                this._sawCompanionFrame = true;
                try { this.handlePayload(payload); }
                catch (e) { console.error('Frame handling error:', e); }
            }
        }
    }

    // --- Repeater text-CLI parsing ---

    // Accumulate the serial byte stream and dispatch complete text lines.
    _onSerialText(chunk) {
        this._serialTextBuffer += this._textDecoder.decode(chunk, { stream: true });
        let nl;
        // (A \r ends a line as well. On boards that get one character at a time,
        // old firmware answers right behind the one in the echo of the command.)
        while ((nl = this._serialTextBuffer.search(/[\r\n]/)) >= 0) {
            const line = this._serialTextBuffer.slice(0, nl).trim();
            this._serialTextBuffer = this._serialTextBuffer.slice(nl + 1);
            if (line) {
                try { this._handleRepeaterLine(line); }
                catch (e) { console.error('Repeater line error:', e, line); }
            }
        }
        this._cliHeard?.();   // (see _cli)
    }

    _handleRepeaterLine(line) {
        // Console tap: while a command typed in the Repeater console is in
        // flight, mirror the CLI's reply lines there (packet-log lines excluded),
        // then let the line through to the normal handlers below — a "get radio"
        // or "neighbors" typed by hand updates the app just like its own polls.
        if (this._cliPending) this._cliTap(line);
        // RAW packet dump (MESH_PACKET_LOGGING builds): decode for full path /
        // last-hop, hold it until the matching summary line brings SNR/RSSI.
        const raw = line.match(/U RAW:\s*([0-9A-Fa-f]+)/);
        if (raw) { this._sawRepeaterReply = true; this._handleRepeaterRaw(raw[1]); return; }

        // Packet-log summary line, e.g.:
        //  12:34:56 - 1/6/2026 U: RX, len=22 (type=2, route=D, payload_len=20) SNR=13 RSSI=-5 score=1000 [C7 -> 43]
        const m = line.match(/^(\d{2}):(\d{2}):(\d{2}) - (\d{1,2})\/(\d{1,2})\/(\d{4}) U: (RX|TX|TX FAIL!), len=(\d+) \(type=(\d+), route=([DF]), payload_len=(\d+)\)(?:\s+SNR=(-?\d+)\s+RSSI=(-?\d+)\s+score=(-?\d+))?(?:\s*\[([0-9A-Fa-f]{2}) -> ([0-9A-Fa-f]{2})\])?/);
        if (m) {
            this._sawRepeaterReply = this._sawLogLine = true;
            if (!this._isReadAgain(line)) this._handleRepeaterLogLine(m);
            return;
        }

        // CLI reply text — strip the "  -> " prefix the repeater puts on line 1.
        const body = line.replace(/^->\s*/, '');
        // A "  -> ..." prefixed line is a CLI reply → this really is a repeater.
        if (body !== line) { this._sawRepeaterReply = true; this._cliReply = body; this._cliHeard?.(true); }

        // The answer to "powersaving" (ours, or typed in the console) follows
        // its echo: "on…" or "off", "Unknown command" on firmware before v1.12.
        // Before v1.16, "powersaving on" and "… off" are answered with "ok". It
        // may come late: with "on", a board falls asleep right away.
        if (/^powersaving\b/.test(line)) { this._napsNext = line; if (line !== 'powersaving') this._naps = null; return; }
        if (this._napsNext) {
            const naps = /^on\b/.test(body === 'ok' ? this._napsNext.slice(12) : body);
            this._napsNext = false;
            if (naps && !this._naps) this._cliAppend('Power saving is on. An ESP32 board then sleeps between the packets, hardly hears the app, '
                + 'and packets come in late. To measure, turn it off: powersaving off', 'cli-note');
            this._naps = naps;
            return;
        }

        // The echo of 'log': the dump begins (the last one may have been cut off).
        if (line === 'log') { this._logAt = 0; return; }

        // End of a 'log' dump → erase the file so the next dump is only-new. But
        // not an empty one: a packet logged meanwhile would be lost. (Only once
        // a minute, in case the log has lines that we don't recognize.)
        if (body === 'EOF') {
            this._emptyDumps = this._sawLogLine ? 0 : (this._emptyDumps ?? 0) + 1;
            this._sawLogLine = false;
            this._logAt = 0;
            if (this._emptyDumps % 24 === 0) this._cli('log erase');
            return;
        }
        if (body === 'log erased') { this._logRead = []; return; }

        // Reply to our 'get radio' probe: "> 869.525,250,11,5" (freq MHz, BW
        // kHz, SF, CR). Matched BEFORE the positional lat/lon queue — a 4-field
        // CSV can never be one of its bare-decimal replies.
        const rm = body.match(/^>\s*(\d+(?:\.\d+)?),(\d+(?:\.\d+)?),(\d+),(\d+)$/);
        if (rm) {
            this._sawRepeaterReply = true;
            this._setRadioConfig({
                freqKhz: Math.round(parseFloat(rm[1]) * 1000),
                bwKhz: parseFloat(rm[2]),
                sf: parseInt(rm[3], 10),
                cr: parseInt(rm[4], 10),
            });
            return;
        }

        // Reply to our get lat / get lon location probe. The firmware answers
        // each with a bare "> <decimal>" carrying no field name, so we map the
        // replies to fields in the order we asked (lat first, then lon).
        if (this._pendingPosFields && this._pendingPosFields.length) {
            const pm = body.match(/^>\s*(-?\d+(?:\.\d+)?)$/);
            if (pm) {
                this._sawRepeaterReply = true;
                const field = this._pendingPosFields.shift();
                const val = parseFloat(pm[1]);
                if (field === 'lat') this._repeaterLat = val; else this._repeaterLon = val;
                if (!this._pendingPosFields.length) {
                    clearTimeout(this._posQueryTimer);
                    this._setDeviceLocation(this._repeaterLat, this._repeaterLon);
                }
                return;
            }
        }

        // Neighbours-table row: "<8 hex>:<secs_ago>:<snr*4>".
        const nb = body.match(/^([0-9A-Fa-f]{8}):(\d+):(-?\d+)$/);
        if (nb) { this._sawRepeaterReply = true; this._handleNeighborLine(nb[1], parseInt(nb[2], 10), parseInt(nb[3], 10)); return; }

        // Reply to our 'get name' probe: "> <any text>". Deliberately checked
        // AFTER every structured pattern (radio CSV, positional decimals,
        // neighbour rows), so those can't be swallowed as a "name" — the CLI
        // answers in request order, which puts the name reply last anyway.
        if (this._pendingNameQuery) {
            const nm = body.match(/^>\s*(.+)$/);
            if (nm) {
                this._sawRepeaterReply = true;
                this._pendingNameQuery = false;
                this._setDeviceNodeName(nm[1]);
                return;
            }
        }

        // Other replies (logging on/off, -none-, errors, command echoes) ignored.
    }

    // A line of the packet log: have we had it before? The log starts again with
    // the same lines if they couldn't be erased (say the repeater has fallen
    // asleep before it got the command). They count once.
    _isReadAgain(line) {
        if (this._sawRepeaterRaw) return false;   // (printed at once, not read from the log)
        const at = this._logAt++;
        if (this._logRead[at] === line) return true;
        this._logRead.length = at;
        this._logRead.push(line);
        return false;
    }

    // Decode a RAW packet dump and queue it for pairing with the summary line
    // that carries SNR/RSSI, giving full last-hop attribution.
    //
    // NOTE: unverified against a real MESH_PACKET_LOGGING build. On the firmware
    // I've seen, RAW dumps stream to serial in real time (logRxRaw) while summary
    // lines live in the log file we poll — so the two arrive on different timing.
    // Hence a generous window and type+length matching rather than strict
    // adjacency. May need tuning once tested on a logging-enabled repeater.
    _handleRepeaterRaw(hex) {
        if (!this._sawRepeaterRaw) {
            this._sawRepeaterRaw = true;
            // Logging build detected: every received packet now streams live as a
            // RAW dump + summary line, with the full path for true last-hop
            // attribution. The polled 'log' file is the same packets a second time,
            // so stop reading it — its summary lines arrive with no RAW to pair
            // with and would otherwise land as phantom 'unknown' duplicates next to
            // the real identified entry.
            this._stopLogPolling();
            this._stopRepeaterLog().catch(() => {});
        }
        let packet;
        try { packet = MeshCoreDecoder.decode(hex); } catch (e) { return; }
        if (!packet || !packet.isValid) return;
        // Adverts carry node name/pubkey/location — feed contacts right away so
        // repeater names resolve even if no summary line pairs with this dump.
        this._ingestContactFromPacket(packet);
        const payloadLen = packet.payload?.raw ? packet.payload.raw.length / 2 : null;
        const now = Date.now();
        this._pendingRaw.push({ packet, rawHex: hex, payloadType: packet.payloadType, payloadLen, t: now });
        const cutoff = now - 6000;
        this._pendingRaw = this._pendingRaw.filter(r => r.t >= cutoff).slice(-16);
    }

    // A neighbours-table entry: identified repeater + SNR + age. Dedup on the
    // real heard-time (so we only add a point when the node is heard afresh), but
    // stamp the point at reception time — the table can report a long-ago advert,
    // and an old timestamp would drop it straight out of the display window.
    _handleNeighborLine(id, secsAgo, snrX4) {
        const fullId = id.toUpperCase();
        const heardEpoch = Date.now() - secsAgo * 1000;
        const prev = this._neighborSeen.get(fullId) ?? 0;
        if (heardEpoch <= prev + 2000) return;   // same reading (allow 1 s rounding jitter)
        this._neighborSeen.set(fullId, heardEpoch);
        if (this._collecting) this._rememberCapture();
        const snr = snrX4 / 4;
        const hash = 'nbr-' + fullId + '-' + heardEpoch;
        this._ingestPacket(hash, fullId, 'Repeater Neighbour', null, snr, null,
            { repeaterNeighbor: true, secsAgo }, null, this._myLocation());
    }

    _handleRepeaterLogLine(m) {
        if (m[7] !== 'RX') return;   // outgoing TX carries no SNR/RSSI — ignore entirely

        const len        = parseInt(m[8], 10);
        const payloadType = parseInt(m[9], 10);
        const route      = m[10];                 // 'D' | 'F'
        const payloadLen = parseInt(m[11], 10);
        const snr  = m[12] != null ? parseInt(m[12], 10) : null;
        const rssi = m[13] != null ? parseInt(m[13], 10) : null;
        const src  = m[15] ? m[15].toUpperCase() : null;
        const dest = m[16] ? m[16].toUpperCase() : null;

        // Reception time = now (when the line reached us). The repeater's own
        // clock string is unreliable — an unset RTC stamps packets years off,
        // which would push them outside the chart/map TTL window.

        // Rich path (logging build): a RAW dump for this same packet should be
        // queued — pairing gives the real last hop from the decoded path.
        if (this._pendingRaw.length) {
            let idx = -1;
            for (let i = this._pendingRaw.length - 1; i >= 0; i--) {
                const r = this._pendingRaw[i];
                if (r.payloadType === payloadType && (r.payloadLen == null || r.payloadLen === payloadLen)) { idx = i; break; }
            }
            if (idx >= 0) {
                const r = this._pendingRaw.splice(idx, 1)[0];
                this._processPacket(r.packet, r.rawHex, snr, rssi);
                return;
            }
        }

        // Stock fallback: no usable hop identity — a flood line names the origin
        // (not the node we actually heard), and direct traffic is almost always
        // our own nearby companion. So bucket by route only, and never merge.
        //
        // On a logging build, though, every real packet is captured by the live
        // RAW+summary pairing above. An unpaired summary here is then a redundant
        // copy from the polled 'log' file (one may still be in flight when the
        // first RAW flips us to logging mode) — not a new packet — so suppress it
        // rather than spawn a phantom 'unknown' alongside the identified entry.
        if (this._sawRepeaterRaw) return;

        const col  = route === 'D' ? 'direct' : 'unknown';
        const hash = this._makeUnknownHash();
        const type = (route === 'D' ? 'Direct ' : 'Flood ') + Utils.getPayloadTypeName(payloadType);
        const meta = { repeaterLog: true, route, payloadType, len, payloadLen, src, dest };
        this._ingestPacket(hash, col, type, null, snr, rssi, meta, null, this._myLocation());

        // Summary lines with no accompanying RAW dump ⇒ stock firmware ⇒ limited
        // data. Surface the caveat once.
        if (!this._repeaterStockNoticed) {
            this._repeaterStockNoticed = true;
            this._showRepeaterNotice();
        }
    }

    _showRepeaterNotice() {
        document.getElementById('repeaterNotice')?.classList.remove('hidden');
    }

    // Read the repeater's own configured position once over the CLI. There's no
    // single command for both, and the replies are unlabelled ("> <decimal>"),
    // so we ask lat then lon and pair the answers by order (see the parser in
    // _handleRepeaterLine). A repeater with no position set answers "> 0.0",
    // which _setDeviceLocation treats as unset. Firmware that doesn't know the
    // commands answers non-numerically, so the pending fields simply time out.
    async _queryRepeaterLocation() {
        this._repeaterLat = null;
        this._repeaterLon = null;
        this._pendingPosFields = ['lat', 'lon'];
        await this._cli('get lat').catch(() => {});
        await this._cli('get lon').catch(() => {});
        // Radio settings ride along: the reply ("> freq,bw,sf,cr") is
        // self-describing, so it needs no slot in the ordered pos queue.
        await this._cli('get radio').catch(() => {});
        // Node name last — its reply ("> <any text>") is recognised by being
        // the one awaited free-form reply left after the structured ones.
        this._pendingNameQuery = true;
        await this._cli('get name').catch(() => {});
        clearTimeout(this._posQueryTimer);
        this._posQueryTimer = setTimeout(() => {
            this._pendingPosFields = [];
            this._pendingNameQuery = false;
        }, 5000);
    }

    // Repeater data is pulled, not pushed. Both the neighbours table and the
    // packet log are polled over the CLI (reading them transmits nothing). The
    // log is a stored file with no streaming, so each cycle we dump it ('log')
    // and clear it ('log erase' on the EOF marker) to get only-new entries.
    // --- Repeater console (USB repeater text CLI) ---

    _setupRepeaterConsole() {
        this._cliLogEl = document.getElementById('cliLog');
        this._cliInputEl = document.getElementById('cliInput');
        this._cliHistory = [];
        this._cliHistIdx = 0;
        this._cliPending = null;
        document.getElementById('cliForm')?.addEventListener('submit', e => {
            e.preventDefault();
            this._cliSubmit();
        });
        this._cliInputEl?.addEventListener('keydown', e => {
            if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
            const h = this._cliHistory;
            if (!h.length) return;
            e.preventDefault();
            this._cliHistIdx = Math.max(0, Math.min(h.length, this._cliHistIdx + (e.key === 'ArrowUp' ? -1 : 1)));
            this._cliInputEl.value = h[this._cliHistIdx] ?? '';
        });
    }

    _showRepeaterConsole(show, title = 'Repeater console') {
        document.getElementById('cliWrap')?.classList.toggle('hidden', !show);
        // The companion has its own Restart button in Radio tools.
        document.getElementById('cliRestartRow')?.classList.toggle('hidden', !show || title !== 'Repeater console');
        const t = document.getElementById('cliTitle');
        if (t) t.textContent = title;
        if (!show) this._cliPending = null;
    }

    // Companion firmware with the text CLI over the companion protocol.
    _companionCli() { return (this._fwVer ?? 0) >= 14; }

    // Run one CLI command on the companion (CMD_RUN_CLI_COMMAND, 66 →
    // RESP_CODE_CLI_REPLY, 29). Resolves to the reply text, false when the
    // firmware answered ERR, or null with no reply.
    async _companionCli1(cmd) {
        const r = await this._companionCall(this._cliFrame(cmd), [29, 1]);
        if (!r) return null;
        if (r[0] === 1) return false;
        return new TextDecoder().decode(r.subarray(1)).replace(/\r/g, '');
    }

    _cliFrame(cmd) {
        const text = new TextEncoder().encode(cmd);
        const frame = new Uint8Array(1 + text.length);
        frame[0] = 66; frame.set(text, 1);
        return frame;
    }

    // Read both RX gain states and show a switch for each one the board
    // supports: "get radio.rxgain" → "> on|off" (radio chip, always present
    // on v14); "get radio.fem.rxgain" → "> on|off" only on boards with a
    // controllable external LNA ("Error: unsupported" / "Unknown command"
    // otherwise).
    async _readRxGain() {
        const parse = r => { const m = typeof r === 'string' && r.match(/^>\s*(on|off)\b/i); return m ? m[1].toLowerCase() === 'on' : null; };
        const link = this._link();
        const boost = parse(await this._companionCli1('get radio.rxgain'));
        if (this._link() !== link) return;   // disconnected; a new connection asks for itself
        const fem = parse(await this._companionCli1('get radio.fem.rxgain'));
        if (this._link() !== link || this.conn.mode !== 'companion') return;
        const apply = (wrapId, chkId, v) => {
            document.getElementById(wrapId)?.classList.toggle('hidden', v == null);
            const c = document.getElementById(chkId);
            if (c && v != null) { c.checked = v; c.disabled = false; }
        };
        apply('rxBoostWrap', 'rxBoostChk', boost);
        apply('femLnaWrap', 'femLnaChk', fem);
        document.getElementById('rxGainRow')?.classList.toggle('hidden', boost == null && fem == null);
        // Boosted gain is the firmware default; "off" is usually a leftover
        // (e.g. the 1.14.1 upgrade bug) and silently costs sensitivity.
        const note = document.getElementById('rxGainNote');
        if (note && !note.dataset.msg) note.textContent = boost === false ? '⚠ boosted gain is off — lower sensitivity' : '';
    }

    async _setRxGain(key, chk) {
        const want = chk.checked;
        chk.disabled = true;
        const reply = await this._companionCli1(`set ${key} ${want ? 'on' : 'off'}`);
        const note = document.getElementById('rxGainNote');
        const ok = typeof reply === 'string' && /^OK/i.test(reply.trim());
        if (!ok) {
            chk.checked = !want;
            this._toolNote(note, reply == null ? 'No reply from the radio.'
                : reply === false ? 'Not supported by this firmware.' : reply.trim() || 'The radio refused the change.',
                () => { note.textContent = ''; this._readRxGain(); });
        }
        await this._readRxGain();
        chk.disabled = false;
    }

    // --- Device restart ---

    // Restart the connected device and reconnect once it's back. Repeater: the
    // "reboot" CLI command. Companion: on firmware v1.18+ (protocol v14) the
    // CLI "reboot" via CMD_RUN_CLI_COMMAND, else CMD_REBOOT (19) + "reboot".
    // Neither replies — the radio just resets. The CLI route is preferred
    // because CMD_REBOOT first rewrites the contacts file when it has unsaved
    // changes. On nRF52 a second settings write landing in the middle of that
    // can corrupt the file system, which is then formatted at boot — the node
    // loses its name, key and settings (seen on a T1000-E). Firmware up to
    // v1.19.0 doesn't guard against it, and unsubscribing as we disconnected
    // used to cause such a write; we no longer do (see _connectToDeviceInner).
    // The CLI reboot writes nothing first; the only cost is contacts not yet
    // saved, which return with their next advert. We then close our side
    // ourselves rather than wait for the link to die: over a USB-UART bridge
    // (CH340/CP210x) the port stays open across the reset, and over BLE/TCP
    // the drop can take a while to be noticed. The closure counts as intended
    // (no alarm), and the reconnect cycle starts after a few seconds — even
    // with Auto-reconnect off, since a restart asked for by the user implies
    // "and come back". Where the browser won't let us (see _canAutoReconnect),
    // the status asks the user to connect again.
    async _restartDevice(confirmed = false) {
        const mode = this.conn.mode;
        if (!this.conn.established || (mode !== 'companion' && mode !== 'repeater')) return;
        const id = this._lastConnectedId;
        // Where a reconnect needs a user gesture (Bluetooth in most browsers),
        // retrying would only fail and end in the alarm.
        const comeBack = !!id && this._canAutoReconnect(id);
        if (!confirmed && !confirm('Restart the device?\n\nThe connection drops while it restarts; '
            + (comeBack ? 'the app reconnects automatically when it is back (about 10 s).' : 'connect again when it is back (after about 10 s).')
            + (window.AndroidSerial && id?.startsWith('serial:') ? ' Android may ask you then to allow the USB access again.' : '')
            + (mode === 'companion' && !this._companionCli()
                ? '\n\nNote: with this older firmware a restart can, rarely, wipe the device\'s settings and key on nRF52 boards (e.g. T1000-E, RAK). Keep a backup (export it in the MeshCore app). Firmware v1.18 or newer restarts more safely.'
                : ''))) return;
        // Mark the drop as intended BEFORE sending: boards with native USB
        // (nRF52, ESP32-S3) vanish from the bus the instant they reset, so the
        // read loop can end — and would raise the alarm — before we close.
        // _restartPending also keeps the Android capture service up across
        // the gap until the reconnect starts. It is cleared when the user takes
        // over: disconnects, or starts a connection by hand.
        this.conn.intendDisconnect();
        this._restartPending = true;
        this.updateStatus('Restarting device…', 'connecting');
        const sent = mode === 'companion'
            ? this._sendFrame(new Uint8Array([this._companionCli() ? 66 : 19, ...new TextEncoder().encode('reboot')]))
            : this._serialWriteText('reboot\r\n');
        // Don't insist on an acknowledgement: an ESP32 on Bluetooth resets
        // before it gets out, so we would be waiting for the link to time out.
        await Promise.race([sent.catch(() => {}), new Promise(r => setTimeout(r, 1000))]);
        this._cliAppend?.('Restarting the device…', 'cli-note');
        await new Promise(r => setTimeout(r, 600));    // let the command leave before we close
        if (!this._restartPending) return;
        if (this.conn.established) await this.disconnect({ restarting: true });
        if (!this._restartPending) return;
        if (!comeBack) {
            this._cancelRestart();
            this._stopCaptureServiceIfIdle();
            this.updateStatus('Device restarting — connect again when it is back', 'disconnected');
            return;
        }
        this.updateStatus('Restarting device…', 'connecting');
        clearTimeout(this._restartReconnectTimer);
        this._restartReconnectTimer = setTimeout(() => {
            this._restartPending = false;
            if (this.device || this.serialPort || this.reconnect.active) return;
            this._lastConnectedId = id;
            this.reconnect.start();
            this._startPairingWatch();
        }, 4000);
    }

    _cancelRestart() {
        clearTimeout(this._restartReconnectTimer);
        this._restartPending = false;
    }

    // --- Radio tools (companion) ---

    _setupRadioTools() {
        document.getElementById('txPowerForm')?.addEventListener('submit', e => { e.preventDefault(); this._setTxPower(); });
        document.getElementById('traceForm')?.addEventListener('submit', e => { e.preventDefault(); this._runTrace(); });
        document.getElementById('rxBoostChk')?.addEventListener('change', e => this._setRxGain('radio.rxgain', e.target));
        document.getElementById('restartCompanionBtn')?.addEventListener('click', () => this._restartDevice());
        document.getElementById('restartRepeaterBtn')?.addEventListener('click', () => this._restartDevice());
        document.getElementById('femLnaChk')?.addEventListener('change', e => this._setRxGain('radio.fem.rxgain', e.target));
    }

    // A companion is connected and identified (SELF_INFO): show the tools and
    // ask which protocol version it speaks — the CLI console needs v14+, and so
    // does checking the age of the radio's GPS position.
    _onCompanionReady() {
        document.getElementById('toolsWrap')?.classList.remove('hidden');
        // Only once the contact sync is over (finished or given up) — an
        // injected command can stall the dump, and over BLE SELF_INFO arrives
        // before the dump has even started. Its end calls back here.
        if (!this._contactsSynced || this._contactsFetchActive) return;
        if (this._fwVer != null) {
            if (this._companionCli() && !this._rxGainRead) { this._rxGainRead = true; this._readRxGain(); }
            return;
        }
        // Unanswered, the question is repeated after 5 s, twice at most (every
        // SELF_INFO gets us here, so once a second while the position comes
        // from the radio).
        const now = Date.now();
        if (this._devQueries && (this._devQueries >= 3 || this._toolBusy || Math.abs(now - this._devQueryAt) < 5000)) return;
        this._sendDeviceQuery();
    }

    _sendDeviceQuery() {
        this._devQueries++;
        this._devQueryAt = Date.now();
        this._sendFrame(new Uint8Array([22, 3])).catch(() => {});   // CMD_DEVICE_QUERY, app protocol v3
    }

    // Packets count as soon as we are connected, while the contact list — up to
    // half a minute of it the first time — is still coming in and must not be
    // interrupted. So if packets take their position from the radio, find out
    // before it how old that is. Without an answer, go on after 1.5 s.
    async _checkGpsFirst() {
        if (this._locSource !== 'device') return;
        let timer;
        await new Promise(resolve => {
            this._gpsKnown = resolve;
            timer = setTimeout(resolve, 1500);
            this._sendDeviceQuery();       // the reply leads to the question about the GPS
        });
        clearTimeout(timer);
        this._gpsKnown = null;
    }

    // RESP_CODE_DEVICE_INFO: [1] = protocol version code, [60-79] = firmware
    // version string (e.g. "v1.10.0", NUL-padded; older firmware may omit it).
    _handleDeviceInfo(payload) {
        if (payload.length < 2) return;
        this._fwVer = payload[1];
        this._fwName = null;
        if (payload.length >= 61) {
            try {
                const end = payload.indexOf(0, 60);
                const v = new TextDecoder().decode(payload.subarray(60, end < 0 ? Math.min(payload.length, 80) : end)).trim();
                if (/^[\x20-\x7e]{1,20}$/.test(v)) this._fwName = v;
            } catch (_) {}
        }
        if (this.conn.mode !== 'companion') return;
        if (this._companionCli()) {
            this._showRepeaterConsole(true, 'Companion console');
            if (this._gpsKnown) this._sendFrame(this._cliFrame(GPS_COMMAND)).catch(() => {});
            else if (this._deviceRefreshTimer) this.devicePos.ask();   // the GPS state, if it's wanted
        } else this._gpsKnown?.();
        this._onCompanionReady();
        this._updateFwNote();
        this._updateLocSourceWarning();
    }

    // What the radio says about its GPS (see device-position.js), null while
    // unknown. Firmware without the CLI doesn't even get asked.
    _gpsStatus() {
        if (this._fwVer != null && !this._companionCli()) return { state: 'unsupported' };
        return this.devicePos.gps();
    }

    _handleGpsReply(text) {
        this.devicePos.gotGps(text);
        this._gpsKnown?.();
        this._updateLocSourceWarning();
        this._updateFwNote();
    }

    // Tell the user what an older companion firmware can't do here, instead
    // of the console silently not appearing.
    _updateFwNote() {
        // Header: firmware version next to the device name and radio preset.
        const hdr = document.getElementById('deviceFw');
        if (hdr) {
            const show = this._fwVer != null;
            const old = show && !this._companionCli();
            hdr.textContent = show ? `fw ${this._fwName ? this._fwName + ' · ' : ''}protocol v${this._fwVer}` : '';
            hdr.title = !show ? '' : old
                ? 'Companion firmware and protocol version — older firmware: some Radio tools are unavailable (see Radio tools)'
                : 'Companion firmware and protocol version';
            hdr.classList.toggle('device-fw-old', old);
            hdr.classList.toggle('hidden', !show);
        }
        const el = document.getElementById('fwNote');
        if (!el) return;
        const missing = [];
        if (this._fwVer != null && this._fwVer < 8)
            missing.push('Discover nodes needs firmware v1.10.0 or newer (protocol v8)');
        if (this._fwVer != null && !this._companionCli())
            missing.push('the RX gain switches and the companion console need firmware v1.18.0 or newer (protocol v14)');
        // Only of interest while the packets' positions come from the radio.
        if (this._locSource === 'device' && this._gpsStatus()?.state === 'unsupported')
            missing.push('checking the age of the radio\'s GPS position needs firmware v1.19.0 or newer');
        const fw = this._fwName ? `firmware ${this._fwName}, protocol v${this._fwVer}` : `protocol v${this._fwVer}`;
        el.textContent = missing.length
            ? `⚠ Older companion firmware (${fw}): ${missing.join('; ')}. Update the radio's firmware to use it.`
            : '';
        el.classList.toggle('hidden', !missing.length);
    }

    _hideCompanionTools() {
        document.getElementById('toolsWrap')?.classList.add('hidden');
        this.devicePos.reset();
        this._gpsKnown?.();
        this._devQueries = 0;
        this._rxGainRead = false;
        this._contactsSynced = false;
        this._fwVer = null;
        this._fwName = null;
        document.getElementById('fwNote')?.classList.add('hidden');
        document.getElementById('deviceFw')?.classList.add('hidden');
        for (const id of ['rxGainRow', 'rxBoostWrap', 'femLnaWrap']) document.getElementById(id)?.classList.add('hidden');
        for (const id of ['traceResult', 'rxGainNote']) { const el = document.getElementById(id); if (el) { el.textContent = ''; delete el.dataset.msg; } }
        this._toolLate = null;
        this._txPower = null;
        this._toolWaiter?.resolve(null);
        for (const done of this._traceWaiters?.values() ?? []) done(null);
    }

    _noteTxPower(dbm, max) {
        const changed = dbm !== this._txPower;
        this._txPower = dbm;
        const input = document.getElementById('txPowerInput');
        if (!input) return;
        if (max > 0 && max <= 40) input.max = String(max);
        // Don't overwrite what the user is typing.
        if (changed && document.activeElement !== input) input.value = String(dbm);
        const note = document.getElementById('txPowerNote');
        if (note && !note.dataset.msg) note.textContent = max > 0 && max <= 40 ? `max ${max} dBm` : '';
    }

    // A transient message in a tool's note slot; after 4 s the slot goes
    // back to its normal content (`restore`, default: the TX power hint).
    _toolNote(el, msg, restore) {
        if (!el) return;
        el.dataset.msg = '1';
        el.textContent = msg;
        clearTimeout(el._t);
        el._t = setTimeout(() => {
            delete el.dataset.msg;
            if (restore) restore();
            else this._noteTxPower(this._txPower, Number(document.getElementById('txPowerInput')?.max));
        }, 4000);
    }

    // Send one companion command and wait for its reply frame (one of
    // `codes`). Calls run one at a time; while one is in flight the app's
    // own battery / noise-floor polls pause, and a short head start lets a
    // poll reply already on its way arrive first — replies come in request
    // order, and an old firmware answers the stats poll with the same ERR
    // code we wait for. Resolves to the reply payload, or null on timeout.
    _companionCall(bytes, codes, timeoutMs = 5000) {
        // For this connection, not for whichever is up when its turn comes.
        const link = this._link();
        const gone = () => this._link() !== link || !this._canSend() || this.conn.mode !== 'companion';
        const run = async () => {
            if (gone()) return null;
            // Not into a contact dump or a Discover (whose OK/ERR would look
            // like our reply), nor while a timed-out call's reply may still
            // arrive (it would be taken as this call's) — up to 30 s.
            const t0 = performance.now();
            while ((this._contactsFetchActive || this._discoverActive || this._toolLateActive())
                   && performance.now() - t0 < 30000) await new Promise(r => setTimeout(r, 100));
            this._toolBusy = true;
            try {
                await new Promise(r => setTimeout(r, 300));
                if (gone()) return null;
                return await new Promise(resolve => {
                    const finish = p => { clearTimeout(timer); if (this._toolWaiter === w) this._toolWaiter = null; resolve(p); };
                    const w = { codes, resolve: finish };
                    const timer = setTimeout(() => {
                        // A reply that turns up after this is still ours: swallow it
                        // (for a few seconds) rather than hand it to the next call.
                        this._toolLate = { codes, until: performance.now() + 5000 };
                        finish(null);
                    }, timeoutMs);
                    this._toolWaiter = w;
                    this._sendFrame(bytes).catch(() => finish(null));
                });
            } finally { this._toolBusy = false; }
        };
        const p = (this._toolChain ?? Promise.resolve()).then(run, run);
        this._toolChain = p.catch(() => {});
        return p;
    }

    _toolLateActive() {
        if (this._toolLate && performance.now() > this._toolLate.until) this._toolLate = null;
        return !!this._toolLate;
    }

    async _setTxPower() {
        const input = document.getElementById('txPowerInput');
        const note = document.getElementById('txPowerNote');
        const v = Number(input?.value);
        const max = Number(input?.max) || 30;
        if (!Number.isInteger(v) || v < -9 || v > max) { this._toolNote(note, `Enter a whole number from -9 to ${max}.`); return; }
        // CMD_SET_RADIO_TX_POWER (12): [12, int8 dBm] → OK / ERR
        const r = await this._companionCall(new Uint8Array([12, v & 0xff]), [0, 1]);
        if (r?.[0] === 0) { this._txPower = v; this._toolNote(note, `TX power set to ${v} dBm.`); }
        else this._toolNote(note, r ? 'The radio rejected this value.' : 'No reply from the radio.');
    }

    // Parse "5E", "5E9F" or "5E,8A,5E" into path bytes. IDs must share one
    // length of 1, 2 or 4 bytes (the trace hash sizes, firmware v1.11+ for >1).
    _parseTracePath(text) {
        const ids = text.split(/[\s,>→-]+/).filter(Boolean);
        if (!ids.length) return { error: 'Enter a repeater ID (e.g. 5E) or a path (e.g. 5E,8A,5E).' };
        if (!ids.every(id => /^[0-9a-f]+$/i.test(id))) return { error: 'IDs are hex, e.g. 5E or 5E9F.' };
        const len = ids[0].length;
        if (![2, 4, 8].includes(len) || !ids.every(id => id.length === len))
            return { error: 'All IDs must have the same length: 2, 4 or 8 hex digits.' };
        if (ids.length * len / 2 > 64) return { error: 'Path too long.' };
        const bytes = new Uint8Array(ids.length * len / 2);
        ids.forEach((id, i) => { for (let j = 0; j < len / 2; j++) bytes[i * len / 2 + j] = parseInt(id.substr(j * 2, 2), 16); });
        return { ids: ids.map(i => i.toUpperCase()), bytes, sizeBits: len === 2 ? 0 : len === 4 ? 1 : 2 };
    }

    async _runTrace() {
        const input = document.getElementById('traceInput');
        const out = document.getElementById('traceResult');
        const btn = document.getElementById('traceBtn');
        if (!out || this._traceRunning) return;
        let text = (input?.value ?? '').trim();
        // Empty field + a repeater selected → trace to that repeater.
        const sel = this.selection.col;
        if (!text && sel && /^[0-9a-f]+$/i.test(sel)) { text = sel.slice(0, sel.length >= 4 ? 4 : 2); if (input) input.value = text; }
        const p = this._parseTracePath(text);
        const show = (msg, cls) => { out.innerHTML = ''; const d = document.createElement('div'); if (cls) d.className = cls; d.textContent = msg; out.appendChild(d); };
        if (p.error) { show(p.error, 'tools-note'); return; }
        const tag = (Math.random() * 0xFFFFFFFF) >>> 0;
        // CMD_SEND_TRACE_PATH (36): [36, tag u32, auth u32, flags, path...]
        const frame = new Uint8Array(10 + p.bytes.length);
        const dv = new DataView(frame.buffer);
        frame[0] = 36; dv.setUint32(1, tag, true); dv.setUint32(5, 0, true); frame[9] = p.sizeBits;
        frame.set(p.bytes, 10);
        this._traceRunning = true;
        if (btn) { btn.disabled = true; btn.textContent = 'Tracing…'; }
        show(`Tracing ${p.ids.join(' → ')} …`, 'tools-note');
        try {
            this._traceWaiters ??= new Map();
            const result = new Promise(resolve => this._traceWaiters.set(tag, resolve));
            const r = await this._companionCall(frame, [6, 1]);
            if (!r || r[0] !== 6) {
                this._traceWaiters.delete(tag);
                show(!r ? 'No reply from the radio.'
                    : p.sizeBits
                        ? 'The radio rejected the trace. Longer IDs need firmware v1.11 or newer — with older firmware use 2-digit IDs, e.g. "' + p.ids[0].slice(0, 2) + '".'
                        : 'The radio rejected the trace (invalid path).', 'tools-note');
                return;
            }
            // RESP_CODE_SENT: [6, flood, tag u32, est_timeout ms u32]
            const est = r.length >= 10 ? new DataView(r.buffer, r.byteOffset).getUint32(6, true) : 5000;
            // The firmware's estimate is an ack timeout, tight for a trace: each
            // repeater adds a random retransmit delay, may wait for a busy
            // channel, and (EU) is bound by its duty cycle. So: at least 10 s,
            // else twice the estimate plus slack, at most 45 s (long routes on
            // slow presets).
            const wait = Math.min(45000, Math.max(10000, est * 2 + 3000));
            show(`Tracing ${p.ids.join(' → ')} … (waiting up to ${Math.round(wait / 1000)} s)`, 'tools-note');
            const res = await Promise.race([result, new Promise(rs => setTimeout(() => rs(undefined), wait))]);
            this._traceWaiters.delete(tag);
            if (res === null) { show('Disconnected — trace cancelled.', 'tools-note'); return; }
            if (!res) { show(`No answer within ${Math.round(wait / 1000)} s — the path is broken somewhere (or a repeater was busy). Try again.`, 'tools-note'); return; }
            show(this._formatTrace(res.ids, res.snrs));
        } finally {
            this._traceRunning = false;
            if (btn) { btn.disabled = false; btn.textContent = 'Trace'; }
        }
    }

    // One line per hop: "you → 5E   7.25 dB". snrs[i] = SNR at hop i of the
    // packet from the previous node; the last value is this radio hearing
    // the final hop.
    _formatTrace(ids, snrs) {
        const fmt = v => (v > 0 ? '+' : '') + v.toFixed(2) + ' dB';
        const name = id => { const n = this.contacts.nameForCol(id); return n ? `${id} (${n})` : id; };
        if (ids.length === 1) return `↑ ${name(ids[0])} heard you: ${fmt(snrs[0])}\n↓ you heard ${name(ids[0])}: ${fmt(snrs[1])}`;
        const nodes = ['you', ...ids.map(name), 'you'];
        return snrs.map((v, i) => `${nodes[i]} → ${nodes[i + 1]}   ${fmt(v)}`).join('\n');
    }

    // A console command is in flight: its reply window is still open.
    _cliBusy() {
        const p = this._cliPending;
        if (p && performance.now() > p.until) this._cliPending = null;
        return !!this._cliPending;
    }

    _cliAppend(text, cls) {
        const log = this._cliLogEl;
        if (!log) return;
        const div = document.createElement('div');
        if (cls) div.className = cls;
        div.textContent = text;          // never innerHTML: replies are device text
        log.appendChild(div);
        while (log.childElementCount > 400) log.firstElementChild.remove();
        log.scrollTop = log.scrollHeight;
    }

    async _cliSubmit() {
        const cmd = (this._cliInputEl?.value ?? '').trim();
        if (!cmd) return;
        const companion = this.conn.mode === 'companion' && this._companionCli();
        if (!companion && (this.conn.mode !== 'repeater' || !this.serialPort)) {
            this._cliAppend('Not connected.', 'cli-note');
            return;
        }
        // Commands that would silently break the capture, or restart / wipe
        // the repeater, need an explicit OK.
        const risky = /^(reboot|erase|poweroff|shutdown|start\s+ota|log\s+stop)\b/i.exec(cmd);
        if (risky) {
            const why = /^log/i.test(risky[1])
                ? 'This stops the repeater\'s packet log — the app will stop capturing packets until you send "log start" (or reconnect).'
                : 'This restarts or modifies the repeater firmware/storage, and the connection will drop.';
            if (!confirm(`Send "${cmd}"?\n\n${why}`)) return;
        }
        if (/^reboot$/i.test(cmd)) {            // already confirmed above
            this._cliInputEl.value = '';
            this._restartDevice(true);
            return;
        }
        if (this._cliHistory[this._cliHistory.length - 1] !== cmd) this._cliHistory.push(cmd);
        if (this._cliHistory.length > 50) this._cliHistory.shift();
        this._cliHistIdx = this._cliHistory.length;
        this._cliInputEl.value = '';
        this._cliAppend('> ' + cmd, 'cli-cmd');
        if (companion) {
            // CMD_RUN_CLI_COMMAND (66, protocol v14+) → RESP_CODE_CLI_REPLY (29).
            const reply = await this._companionCli1(cmd);
            if (reply == null) this._cliAppend('(no reply)', 'cli-note');
            else if (reply === false) this._cliAppend('Error — command not supported by this firmware.', 'cli-note');
            else if (!reply.trim()) this._cliAppend('(empty reply)', 'cli-note');
            else for (const l of reply.split('\n')) this._cliAppend(l);
            if (/^set\s+radio\.(fem\.)?rxgain\b/i.test(cmd)) this._readRxGain();   // keep the switches in sync
            return;
        }
        const log = /^log (start|stop)/.exec(cmd);
        if (log) this._logStopped = log[1] === 'stop';
        // Reply window: open for up to 4 s waiting for the first line, then
        // kept open 1 s past the latest reply line (multi-line replies such as
        // "neighbors"), never beyond 10 s in total. It opens when the command
        // goes out; until then (10 s at most) the polls wait for it.
        const p = this._cliPending = { cmd, sentAt: Infinity, until: performance.now() + 10000, echoed: false, got: 0 };
        this._cli(cmd, () => {
            this._cliPending = p;
            p.sentAt = performance.now();
            p.until = p.sentAt + 4000;
            p.hardStop = p.sentAt + 10000;
            setTimeout(() => {
                if (p.got) return;
                if (this._cliPending === p) this._cliPending = null;
                this._cliAppend('(no reply)', 'cli-note');
            }, 4100);
        }).catch(e => {
            p.got = 1;
            if (this._cliPending === p) this._cliPending = null;
            this._cliAppend('Write failed: ' + (e?.message || e), 'cli-note');
        });
    }

    _cliTap(line) {
        if (!this._cliBusy()) return;
        const p = this._cliPending;
        if (performance.now() < p.sentAt) return;   // it hasn't gone out yet
        // Packet-log output is never a command reply.
        if (/U RAW:/.test(line) || /^\d{2}:\d{2}:\d{2} - \d{1,2}\/\d{1,2}\/\d{4} U: /.test(line)) return;
        // The echo of the next command, one of the app's own: the reply is over.
        if (line === this._cliNow && line !== p.cmd) { this._cliPending = null; return; }
        // The CLI echoes the typed command first; anything before that echo
        // is the tail of an earlier (background poll) command. Firmware that
        // doesn't echo: start showing lines shortly after the send instead.
        if (!p.echoed) {
            if (line === p.cmd) { p.echoed = true; return; }
            if (performance.now() - p.sentAt < 400) return;
            p.echoed = true;
        }
        p.got++;
        this._cliAppend(line.replace(/^->\s?/, ''));
        p.until = Math.min(p.hardStop, performance.now() + 1000);
    }

    _startRepeaterPolling() {
        this._stopRepeaterPolling();
        const alive = () => this.conn.mode === 'repeater' && this.serialPort;
        // A round of commands: at once, and again every `ms`. Skipped while a
        // console command is in flight, so its reply isn't interleaved with the
        // poll output (see _cliBusy), and while the last round is still running
        // (a long log takes seconds).
        const poll = (ms, round) => {
            let running = false;
            const ask = async () => {
                if (running || !alive() || this._cliBusy()) return;
                running = true;
                try { for (const c of round()) if (!this._cliBusy()) await this._cli(c); } catch (e) {}
                running = false;
            };
            ask();
            return setInterval(ask, ms);
        };
        this._neighborPollTimer = poll(5000, () => this._naps == null ? ['powersaving', 'neighbors'] : ['neighbors']);
        // ("log start" every time: a repeater that has restarted by itself logs
        // nothing any more, and the port may have stayed open.)
        if (!this._sawRepeaterRaw) this._logPollTimer = poll(2500, () => this._logStopped ? ['log'] : ['log start', 'log']);
    }

    _stopRepeaterPolling() {
        if (this._neighborPollTimer) { clearInterval(this._neighborPollTimer); this._neighborPollTimer = null; }
        this._stopLogPolling();
    }

    // Stop dumping the packet-log file. Used both on disconnect and the moment a
    // logging build is detected (its live stream supersedes the polled file).
    _stopLogPolling() {
        if (this._logPollTimer) { clearInterval(this._logPollTimer); this._logPollTimer = null; }
    }

    // Nobody reads the log any more, so the repeater must not go on writing it:
    // it does so until it restarts, into the flash memory that holds its
    // settings, too. On an nRF52 board (28 kB) that is full after some 250
    // packets.
    async _stopRepeaterLog() {
        await this._cli('log stop');
        await this._cli('log erase');
    }

    // Wrap a MeshCore command in a serial frame and write it to the port.
    // Goes through the same write chain as the text CLI writes — a binary
    // frame racing another write (e.g. the 1 s position/battery polls vs. a
    // contacts-watchdog retry) used to throw on getWriter() and the command
    // was silently lost (callers swallow the error).
    async _serialSendFrame(data) {
        if (!this.serialPort) return;
        const frame = new Uint8Array(3 + data.length);
        frame[0] = 0x3c; // "<" app → radio
        frame[1] = data.length & 0xff;
        frame[2] = (data.length >> 8) & 0xff;
        frame.set(data, 3);
        return this._serialWriteBytes(frame);
    }

    // Transport-agnostic frame send: raw characteristic write over BLE, or
    // length-prefixed frame over serial.
    async _sendFrame(bytes) {
        if (this.conn.transportKind === 'serial') {
            await this._serialSendFrame(bytes);
        } else if (this.bleRxCharacteristic) {
            await this._bleWrite(bytes);
        }
    }

    // Bluetooth writes go one after another, like those to the serial port
    // (_serialWriteBytes): Chrome on Windows and Android refuses a write while
    // the previous one is still under way, and the command would be lost.
    _bleWrite(bytes) {
        const rx = this.bleRxCharacteristic;
        const p = (this._bleWriteChain ?? Promise.resolve()).then(async () => {
            if (this.bleRxCharacteristic !== rx) return;   // its connection is over
            await (this._bleAck ? rx.writeValueWithResponse(bytes) : rx.writeValueWithoutResponse(bytes));
        });
        this._bleWriteChain = p.catch(() => {});
        return p;
    }

    // What the current connection writes to, null when there is none. Also
    // tells one connection from the next.
    _link() {
        return this.conn.transportKind === 'serial' ? this.serialPort : this.bleRxCharacteristic;
    }

    // True when a transport is up and able to accept commands.
    _canSend() { return !!this._link(); }

    async sendAppStart() {
        // CMD_APP_START = [0x01, app_ver 0x03, 6 padding bytes, app_name (UTF-8)].
        // app_name only identifies this client to the device (informational, not
        // echoed back in SELF_INFO), so its length is irrelevant — the frame stays
        // tiny either way.
        const header = [0x01, 0x03, 0x20, 0x20, 0x20, 0x20, 0x20, 0x20];
        const name = new TextEncoder().encode('signal-tester');
        const payload = new Uint8Array(header.length + name.length);
        payload.set(header, 0);
        payload.set(name, header.length);
        await this._sendFrame(payload);
    }

    // Ask the companion for its battery level. The device NEVER pushes this on
    // its own — RESP_CODE_BATT_AND_STORAGE (0x0c) only ever answers an explicit
    // CMD_GET_BATT_AND_STORAGE (0x14). (That's why the battery used to appear
    // only while the official MeshCore client was also connected: ITS periodic
    // queries produced the replies we passively displayed.) Sent once on
    // connect and then refreshed by _startBatteryPoll.
    async sendBatteryQuery() {
        if (!this._canSend()) return;
        try { await this._sendFrame(new Uint8Array([0x14])); } catch (e) {}
    }

    // Refresh the battery reading once a minute while a companion is connected.
    // Cheap (one tiny frame each way) and skipped while a contact fetch is in
    // flight — injecting commands mid-dump can stall the contact stream.
    _startBatteryPoll() {
        clearInterval(this._batteryPollTimer);
        this._batteryPollTimer = setInterval(() => {
            if (this.conn.mode === 'companion' && this._canSend() && !this._contactsFetchActive && !this._toolBusy) {
                this.sendBatteryQuery();
            }
        }, 60000);
        // Noise floor polls much faster than the battery — it feeds a chart
        // line, so 10 s resolution matters; the request/reply is ~10 bytes.
        clearInterval(this._noisePollTimer);
        this._noisePollTimer = setInterval(() => {
            if (this.conn.mode === 'companion' && this._canSend() && !this._contactsFetchActive && !this._toolBusy) {
                this._sendFrame(new Uint8Array([56, 1])).catch(() => {});   // CMD_GET_STATS type RADIO
            }
        }, 10000);
    }

    async sendGetContacts() {
        if (!this._canSend()) return;
        this._contactsCleared = false;
        this._contactsRetries = 0;
        this._contactsLastStallSize = -1;
        this._contactsFetchedKeys.clear();
        this._contactsFetchActive = true;
        this._setContactsLoading(true);
        await this._sendGetContactsCmd();
    }

    // Send the raw CMD_GET_CONTACTS frame and arm the stall watchdog. Separate
    // from sendGetContacts() so a retry can re-request without resetting the
    // retry counter.
    async _sendGetContactsCmd() {
        // CMD_GET_CONTACTS = 0x04; optional 4-byte LE lastmod for incremental sync
        // The marker is per companion (its own clock) — see ContactsDirectory.
        const lastmod = this.contacts.lastmodFor(this._selfPubKey);
        const cmd = new Uint8Array(lastmod > 0 ? 5 : 1);
        cmd[0] = 0x04;
        if (lastmod > 0)
            new DataView(cmd.buffer).setUint32(1, lastmod, true);
        this._armContactsWatchdog();
        try { await this._sendFrame(cmd); }
        catch (e) {
            if (!this._contactsFetchActive) return;   // disconnected meanwhile
            this._setContactsError('Contact request failed: ' + (e?.message || e));
            // Let the watchdog repeat it, or give up in the end: all the polls
            // wait for this fetch to be over.
            this._armContactsWatchdog();
        }
    }

    _armContactsWatchdog() {
        clearTimeout(this._contactsStallTimer);
        this._contactsStallTimer = setTimeout(() => this._onContactsStall(), CONTACTS_STALL_MS);
    }

    // The contact stream went quiet before END_OF_CONTACTS — almost always a
    // dropped frame on a busy BLE link. Re-request and merge; contacts upsert by
    // key, so each pass fills more gaps. Stop once a pass adds nothing new (the
    // list is as complete as it'll get — likely just the END frame was lost) or
    // after the retry cap.
    _onContactsStall() {
        if (!this._canSend() || this.conn.mode !== 'companion') {
            this._contactsFetchActive = false;
            this._setContactsLoading(false);
            return;
        }
        // Count only what THIS fetch has pulled, not the whole contact map
        // (which may already hold CSV-imported or previously-known contacts).
        const fetched = this._contactsFetchedKeys.size;
        const noProgress = this._contactsRetries > 0 && fetched === this._contactsLastStallSize;
        if (noProgress || this._contactsRetries >= CONTACTS_MAX_RETRIES) {
            this._contactsReceiving = false;
            this._contactsFetchActive = false;
            this._updateContactsCount();
            if (fetched === 0) {
                this._setContactsError('Contact fetch failed — try reconnecting.');
            } else {
                // Partial list and further retries aren't pulling the rest — say
                // so rather than stopping silently, so the user knows to reconnect.
                this._setContactsError(`Synced ${fetched} contacts — some may be missing. Reconnect to retry.`);
            }
            this._contactsSynced = true;          // done trying — tools may query now
            this._onCompanionReady();
            return;
        }
        this._contactsLastStallSize = fetched;
        this._contactsRetries++;
        if (this.contactsLoadingMsg) {
            this.contactsLoadingMsg.style.display = '';
            this.contactsLoadingMsg.textContent = `Syncing contacts… (${fetched} so far)`;
        }
        this._sendGetContactsCmd();
    }

    _setContactsLoading(on) {
        if (this.contactsLoadingMsg) {
            this.contactsLoadingMsg.style.display = on ? '' : 'none';
            if (on) this.contactsLoadingMsg.textContent = 'Fetching contacts…';
        }
        if (!on) clearTimeout(this._contactsStallTimer);
    }

    _setContactsError(msg) {
        clearTimeout(this._contactsStallTimer);
        if (this.contactsLoadingMsg) {
            this.contactsLoadingMsg.style.display = '';
            this.contactsLoadingMsg.textContent = msg;
        }
        console.error('[contacts]', msg);
    }

    _parseContact(payload) {
        // byte 0 = code (0x03 RESP_CODE_CONTACT or 0x8A PUSH_CODE_NEW_ADVERT)
        // bytes 1-32  = pub_key
        // byte 33     = type (1=Chat 2=Repeater 3=RoomSrv 4=Sensor)
        // byte 34     = flags, byte 35 = path_len
        // bytes 36-99 = out_path (64 B)
        // bytes 100-131 = adv_name (32 B, null-terminated UTF-8)
        // bytes 132-135 = last_advert (uint32 LE)
        // bytes 136-139 = lat (int32 LE / 1e6)
        // bytes 140-143 = lon (int32 LE / 1e6)
        // bytes 144-147 = lastmod (uint32 LE)
        if (payload.length < 132) return;
        const pubKey = payload.slice(1, 33);
        const pubKeyFull = Array.from(pubKey).map(b => b.toString(16).padStart(2, '0')).join('');
        const type = payload[33];
        const nameEnd = Math.min(132, payload.length);
        let nullIdx = payload.indexOf(0, 100);
        if (nullIdx < 0 || nullIdx > nameEnd) nullIdx = nameEnd;
        const name = new TextDecoder('utf-8').decode(payload.slice(100, nullIdx)).trim();
        let lastAdvert = 0, lat = 0, lon = 0, lastmod = 0;
        if (payload.length >= 136) lastAdvert = payload[132] | (payload[133] << 8) | (payload[134] << 16) | (payload[135] << 24);
        if (payload.length >= 140) lat = ((payload[136] | (payload[137] << 8) | (payload[138] << 16) | (payload[139] << 24)) | 0) / 1e6;
        if (payload.length >= 144) lon = ((payload[140] | (payload[141] << 8) | (payload[142] << 16) | (payload[143] << 24)) | 0) / 1e6;
        if (payload.length >= 148) lastmod = payload[144] | (payload[145] << 8) | (payload[146] << 16) | (payload[147] << 24);
        this.contacts.put({ name: name || null, type, lat, lon, lastAdvert, lastmod, pubKeyFullHex: pubKeyFull });
        // NB: do NOT advance contacts.lastmod here. The incremental-sync marker
        // must only move forward once a FULL contact list has been received
        // (END_OF_CONTACTS). Advancing it per-contact meant an interrupted fetch
        // (e.g. another client grabbed the single-client companion) left the
        // marker partway, so every later reconnect did an incremental sync that
        // skipped the missing contacts — and only restarting the app (which
        // resets the marker to 0) recovered. Re-fetching a contact we already
        // have via push is a harmless upsert.
        return pubKeyFull;
    }

    // What is known of a repeater, with the count and the best values of the
    // Display window. (Those of the column model go back an hour or further, and
    // have packets in them that are deleted by now.)
    _windowStats(col, d, agg = this._windowAgg()) {
        const a = agg?.get(col);
        return a ? { ...d, count: a.count, maxSnr: a.maxSnr, maxRssi: a.maxRssi } : d;
    }
    _windowAgg() { return this.charts.aggregateRepeaterStats(); }

    _colStats(col, agg) {
        // Same source as the Seen Repeaters row: session stats maintained at
        // ingest and widened from disk by _restoreRepStatsFromBase. The old
        // live-chartPoints computation covered only the RAM window, so for a
        // disk-only repeater (selected via an older chart dot, or after the RAM
        // window aged out) it returned null and "Show more" showed nothing —
        // and its counts contradicted the table row next to it.
        const known = this.columns.stats(col);
        if (!known) return null;
        const a = this._windowStats(col, known, agg);
        return { count: a.count, lastRssi: a.lastRssi ?? null, lastSnr: a.lastSnr ?? null,
                 maxRssi: a.maxRssi ?? null, maxSnr: a.maxSnr ?? null };
    }

    // The only repeater shown that matches the filter (a merged one counts, too),
    // null if there are others, or no filter.
    _filteredCol() {
        if (!this.selection.filterActive) return null;
        const cols = (this._visibleCols ?? this.columns.list).filter(c => this.selection.matchesFilter(c));
        return cols.length === 1 ? cols[0] : null;
    }

    // Toggle whether all GPS contacts of a repeater column are kept on the 3D
    // map permanently. Driven by the pushpin button in the map infobox (A).
    _toggleMapPinForCol(col) {
        const contacts = this.contacts.gpsFor(col);
        if (!contacts.length) return;
        const anyPinned = contacts.some(c => this._mapPins.has(c.pubKeyFullHex));
        for (const c of contacts) {
            if (anyPinned) this._mapPins.delete(c.pubKeyFullHex);
            else           this._mapPins.add(c.pubKeyFullHex);
        }
        this._updateMapPins();
        this._updateCornerNotices();
    }

    _updateMapPins() {
        if (!this.signalMap) return;
        const markers = [];
        const seen = new Set();
        // Auto-show the repeater that is selected, or the only one left by the
        // filter, if it has GPS coords
        const sel = this.selection.col;
        const auto = this._filteredCol() ?? (sel && this.selection.matchesFilter(sel) ? sel : null);
        if (auto) {
            for (const c of this.contacts.gpsFor(auto)) {
                if (seen.has(c.pubKeyFullHex)) continue;
                seen.add(c.pubKeyFullHex);
                const isPinned = this._mapPins.has(c.pubKeyFullHex);
                markers.push({ lat: c.lat, lon: c.lon, name: c.name,
                    id: this.displayId(auto), color: this.getRepeaterColor(auto),
                    col: auto, pubKeyFullHex: c.pubKeyFullHex, isPinned });
            }
        }
        // Permanently pinned contacts not already shown via auto-select
        for (const pubKeyFullHex of this._mapPins) {
            if (seen.has(pubKeyFullHex)) continue;
            const contact = this.contacts.get(pubKeyFullHex);
            // A position is required (0,0 = not configured); a NAME is not — a
            // nameless contact still gets a marker labelled with its column id.
            if (!contact || (contact.lat === 0 && contact.lon === 0)) continue;
            // Resolve the live data column so clicking the marker selects the
            // same key the dots/table/chart use; fall back to a 6-char prefix
            // only when the repeater isn't currently in the data.
            const col = this.contacts.colForPubKey(pubKeyFullHex, this.columns.list) ?? pubKeyFullHex.slice(0, 6);
            if (this.selection.filterActive && !this.selection.matchesFilter(col)) continue;
            seen.add(pubKeyFullHex);
            markers.push({ lat: contact.lat, lon: contact.lon, name: contact.name,
                id: this.displayId(col), color: this.getRepeaterColor(col),
                col, pubKeyFullHex, isPinned: true });
        }
        this.signalMap.setStaticMarkers(markers);
        this._updateShowAllBtn();
    }

    // The name, position or ID of a repeater may have changed, or it is another one
    // that a filter stands for now: its marker on the map and the notice about the
    // selected one must follow. (Changes come in bursts.)
    _markersChanged() {
        if (!this.selection?.col && !this.selection?.filterActive && !this._mapPins?.size) return;
        this._filterMoved ||= this.selection.filterKey !== this._filterApplied;
        this._markersTimer ??= setTimeout(() => {
            this._markersTimer = null;
            if (this._filterMoved) { this._applyRepFilter(true); return; }
            this._updateMapPins();
            this._updateCornerNotices();
        }, 300);
    }

    _colHasMapMarker(col) {
        if (!col) return false;
        if (col === this.selection.col && this.contacts.gpsFor(col).length) return true;
        for (const pubKeyFullHex of this._mapPins) {
            if (this.contacts.colForPubKey(pubKeyFullHex, this.columns.list) === col) return true;
        }
        return false;
    }

    _updateContactsCount() {
        if (this.contactsCountEl) this.contactsCountEl.textContent = this.contacts.size;
        if (this.contactsHstat) this.contactsHstat.style.display = this.contacts.size > 0 ? '' : 'none';
    }


    _updateSoundHighlight() {
        const label = this.soundSelect?.closest('.sound-toggle');
        if (!label) return;
        // Only highlight when sound is enabled AND a device is connected — without
        // a connection nothing produces sound anyway.
        const active = (this.soundSelect.value || 'off') !== 'off' && this._canSend();
        label.classList.toggle('sound-active', active);
    }

    // Send one DISCOVER_REQ, then wait 2 s to collect responses before re-enabling the button.
    async startDiscoverSequence(filterMask) {
        const btn = document.getElementById('discoverBtn');
        const cannot = why => {
            if (!btn) return;
            btn.textContent = '⚠ ' + why;
            btn.classList.add('btn-error');
            setTimeout(() => { btn.textContent = 'Discover nodes'; btn.classList.remove('btn-error'); }, 4000);
        };
        if (!this._canSend()) return cannot('Not connected');
        // Repeater CLI: trigger an active neighbour discovery. Responses refresh
        // the repeater's neighbours table (ingested by a later phase).
        if (this.conn.mode === 'repeater') {
            await this._cli('discover.neighbors', () => { this._cliReply = null; });
            // (Room servers don't have the command at all.)
            if (/^unknown/i.test(this._cliReply)) return cannot('Only repeaters with firmware v1.14.0+');
            if (btn) { btn.textContent = 'Discovering…'; setTimeout(() => { btn.textContent = 'Discover nodes'; }, 2000); }
            // Read the table back once responses have had time to arrive (the
            // periodic poll would catch them too, just less promptly).
            setTimeout(() => this._cli('neighbors'), 1500);
            return;
        }
        if (this._fwVer != null && this._fwVer < 8) return cannot('Needs firmware v1.10.0');
        if (this._discoverActive) return; // prevent double-click overlap
        this._discoverActive = true;
        // A Radio tools command is awaiting its OK/ERR: Discover's own reply
        // would be taken for it — let it finish first.
        for (let i = 0; this._toolBusy && i < 100; i++) await new Promise(r => setTimeout(r, 100));

        const tag = (Math.random() * 0xFFFFFFFF) >>> 0;
        if (!this._discoverTags) this._discoverTags = new Map();
        this._discoverTags.set(tag, Date.now());
        // Prune tags older than 30 s
        for (const [t, ts] of this._discoverTags)
            if (Date.now() - ts > 30000) this._discoverTags.delete(t);

        await this.sendDiscoverRequest(filterMask, tag);
        if (btn) btn.textContent = 'Discovering…';

        // Keep button showing "Discovering…" for 2 s to collect responses
        await new Promise(r => setTimeout(r, 2000));
        if (btn) btn.textContent = 'Discover nodes';
        this._discoverActive = false;
    }

    async sendDiscoverRequest(filterMask, tag) {
        if (!this._canSend()) return;
        // CMD_SEND_CONTROL_DATA (0x37) + CTL_TYPE_NODE_DISCOVER_REQ (0x80) + filter + tag (4 B LE)
        // filter bits: 0=Chat, 1=Repeater, 2=Room, 3=Sensor
        if (tag === undefined) tag = (Math.random() * 0xFFFFFFFF) >>> 0;
        const bytes = new Uint8Array([
            0x37, 0x80, filterMask & 0x0F,
            tag & 0xFF, (tag >>> 8) & 0xFF, (tag >>> 16) & 0xFF, (tag >>> 24) & 0xFF,
        ]);
        if (!this._discoverTags) this._discoverTags = new Map();
        this._discoverTags.set(tag, Date.now());
        try {
            await this._sendFrame(bytes);
        } catch (e) { console.error('sendDiscoverRequest:', e); }
    }

    // --- Saved devices (localStorage) ---

    getSavedDevices() {
        return Store.json('devices', []);
    }

    saveDevice(device, nameOverride) {
        let devices = this.getSavedDevices();
        // The live name: a fresh GAP-read name when we have one (see
        // _refreshBleName), else whatever the BLE layer reported — which on a
        // saved-id reconnect can be Android's stale cached name.
        const liveName = nameOverride || device.name;
        // Web Bluetooth's device.id is NOT reliably stable across
        // requestDevice() calls — getDevices() (the zero-friction reconnect
        // path) needs an experimental Chrome flag, so a quick-connect usually
        // falls back to re-pairing, which can mint a fresh id for the very same
        // physical device. Keyed on id alone, those re-pairs piled up duplicate
        // saved entries over time. So also match a prior BLE entry by name
        // (MeshCore names carry a unique suffix) and collapse onto one entry.
        const prior = devices.find(d => d.id === device.id
            || (liveName && d.transport === 'ble' && d.name === liveName));
        const name = liveName || prior?.name || 'Unknown';
        devices = devices.filter(d => d.id !== device.id
            && !(liveName && d.transport === 'ble' && d.name === liveName));
        devices.push({ id: device.id, name, transport: 'ble' });
        Store.set('devices', JSON.stringify(devices));
        this._lastConnectedId = device.id;   // for auto-reconnect
        this._renderSavedDevices();
        return name;
    }

    // The device may have been renamed since it was saved. device.name on a
    // saved-id reconnect is often Android's stale cached name, so read the live
    // GAP "Device Name" (service 0x1800, char 0x2A00) and, if it differs, adopt
    // it for the connection label and the saved entry. Fire-and-forget so it
    // never delays "Connected". No-op on the web: Chrome block-lists the GAP
    // service, so getPrimaryService rejects — caught here, leaving the cached
    // name in place (the requestDevice picker path already gets a fresh name).
    async _refreshBleName(device, server) {
        if (!server) return;
        let live = null;
        try {
            const gap = await server.getPrimaryService('00001800-0000-1000-8000-00805f9b34fb');
            const ch  = await gap.getCharacteristic('00002a00-0000-1000-8000-00805f9b34fb');
            const val = await ch.readValue();
            live = new TextDecoder('utf-8').decode(val).replace(/\0+$/, '').trim();
        } catch (_) { return; }
        // Still the same live connection, and a real new name?
        if (!live || this.device !== device || live === device.name) return;
        this._setConnectedDeviceName(this.saveDevice(device, live));
    }

    // Serial ports expose no stable id or name — only the USB vendor/product id
    // (and only for USB-backed ports). We key the saved entry on those so a
    // previously-authorised port can be re-opened without the picker. Two
    // identical adapters are indistinguishable and collapse to one entry.
    saveSerialPort(port) {
        let info = {};
        try { info = port.getInfo?.() || {}; } catch (e) {}
        // WiFi/TCP companion: saved, too, so that it can be reconnected with one
        // tap (Android only). One that was found in the network is known by its
        // name there (`service`), however often its address changes; any other
        // one is known by its address. `savedAs`: the entry it was called up from.
        if (info.wifi) {
            const { host, port, service: found, savedAs } = info;
            const all = this.getSavedDevices();
            const here = all.filter(d => d.transport === 'wifi' && d.host === host && d.port === port);
            const entry = all.find(d => d.id === savedAs)   // (may have got a new name)
                ?? all.find(d => found && d.service === found)
                // The address was typed in, but it is the radio found there before.
                ?? here.find(d => !found && d.service && d.nodeName === this._deviceNodeName)
                ?? here.find(d => !d.service) ?? {};
            const service = found ?? entry.service;
            const id = `wifi:${service ?? `${host}:${port}`}`, name = `WiFi: ${host}:${port}`;
            Object.assign(entry, { id, name, transport: 'wifi', host, port, service });
            // No second entry for it. (Another radio had the same address once: that one stays.)
            const devices = all.filter(d => d === entry || (d.id !== id && (d.service || !here.includes(d))));
            if (!devices.includes(entry)) devices.push(entry);
            Store.set('devices', JSON.stringify(devices));
            Store.set('wifiHost', host);   // what the form fills in
            Store.set('wifiPort', String(port));
            this._lastConnectedId = id;   // for auto-reconnect
            this._renderSavedDevices();
            this._saveNodeName();
            return name;
        }
        const vid = info.usbVendorId;
        const pid = info.usbProductId;
        const hex4 = n => (n == null ? '????' : n.toString(16).padStart(4, '0').toUpperCase());
        const id = `serial:${hex4(vid)}:${hex4(pid)}`;
        const name = (vid != null || pid != null) ? `USB: ${hex4(vid)}:${hex4(pid)}` : 'USB device';
        const devices = this.getSavedDevices();
        const existing = devices.find(d => d.id === id);
        if (existing) {
            existing.name = name;
            existing.transport = 'serial';
            existing.usbVendorId = vid;
            existing.usbProductId = pid;
        } else {
            devices.push({ id, name, transport: 'serial', usbVendorId: vid, usbProductId: pid });
        }
        Store.set('devices', JSON.stringify(devices));
        this._lastConnectedId = id;   // for auto-reconnect
        this._renderSavedDevices();
        this._saveNodeName();
        return name;
    }

    forgetDevice(deviceId) {
        const devices = this.getSavedDevices().filter(d => d.id !== deviceId);
        Store.set('devices', JSON.stringify(devices));
        if (this._lastConnectedId === deviceId) this._lastConnectedId = null;   // nor reconnect to it — see _maybeReconnect
        this._renderSavedDevices();
    }

    _renderSavedDevices() {
        const el = document.getElementById('savedDevices');
        if (!el) return;
        const devices = this.getSavedDevices();
        if (devices.length === 0) {
            el.classList.add('hidden');
            return;
        }
        el.classList.remove('hidden');
        // d.name and d.id come from the BLE peripheral (advertised/GAP name),
        // and d.nodeName from the device's own config — all attacker-
        // controllable, so escape before injecting as HTML. Non-BT entries
        // carry the technical port label in d.name ("USB: 1A86:7523"); once
        // the node has identified itself, its name is appended in parentheses.
        const label = d => d.nodeName ? `${d.name} (${d.nodeName})` : d.name;
        el.innerHTML = '<span class="saved-label">Saved:</span>' +
            devices.map(d => `
                <span class="saved-device">
                    <button class="saved-btn" data-id="${this._escHtml(d.id)}">${this._escHtml(label(d))}</button>
                    <button class="forget-btn" data-id="${this._escHtml(d.id)}" title="Forget">✕</button>
                </span>
            `).join('');
    }

    // --- Data handling ---

    handleData(event) {
        this._heard = true;   // (see _watchSilence)
        const payload = new Uint8Array(event.target.value.buffer);
        if (payload[0] === 0x05) this._bleHelloDone?.(true);   // SELF_INFO
        this.handlePayload(payload);
    }

    handlePayload(payload) {
        const pushCode = payload[0];
        // The reply to our own question about the GPS is told apart by its tag,
        // whatever else is waiting for a CLI reply (29) at the moment.
        if (pushCode === 29) {
            const gps = gpsReplyText(new TextDecoder().decode(payload.subarray(1)));
            if (gps != null) { this._handleGpsReply(gps); return; }
        }
        // Reply to a Radio tools / console command (see _companionCall):
        // RESP_CODE_OK/ERR/SENT/CLI_REPLY are only ever awaited there.
        if (this._toolWaiter?.codes.includes(pushCode)) { this._toolWaiter.resolve(payload); return; }
        if (this._toolLateActive() && this._toolLate.codes.includes(pushCode)) { this._toolLate = null; return; }
        // RESP_CODE_DEVICE_INFO (0x0D): [1] = firmware protocol version.
        if (pushCode === 0x0d) { this._handleDeviceInfo(payload); return; }
        // RESP_CODE_BATT_AND_STORAGE (0x0C), reply to CMD_GET_BATT_AND_STORAGE:
        // bytes [1-2] = uint16 LE voltage in mV. The storage kB fields that
        // follow are ignored — they track the radio's internal config
        // filesystem (contacts/prefs), which turned out to be a static number;
        // the CRC-error counter (RESP_CODE_STATS) took its display slot.
        if (pushCode === 0x0c) {
            if (payload.length >= 3) {
                this._updateBleBatteryVoltage(payload[1] | (payload[2] << 8));
            }
            return;
        }

        // RESP_CODE_STATS (0x18, v8+ firmware), [1] = stats type. Older firmware
        // answers the request with ERR, simply never parsed here.
        if (pushCode === 0x18) {
            const dv = payload.length >= 4 ? new DataView(payload.buffer, payload.byteOffset) : null;
            if (payload[1] === 1 && payload.length >= 14) {
                // Type RADIO: int16 LE noise floor (dBm) at [2] — the radio's
                // own continuous measurement, unlike the per-packet RSSI−SNR
                // estimate, so it also covers stretches with no traffic.
                this._noteNoiseFloor(dv.getInt16(2, true));
            }
            return;
        }

        // PACKET_SELF_INFO (0x05): the device's own info, returned in reply to
        // APP_START. We only want the configured advertised position from it.
        if (pushCode === 0x05) { this._handleSelfInfo(payload); return; }

        // Contact list responses (from CMD_GET_CONTACTS = 0x04): CONTACTS_START,
        // the contacts, END_OF_CONTACTS
        if (pushCode === 0x02) {
            this._contactsReceiving = true;
            this._armContactsWatchdog();   // stream started — reset the stall timer
            return;
        }
        if (pushCode === 0x03) {
            if (this._contactsReceiving) {
                const key = this._parseContact(payload);
                if (key) this._contactsFetchedKeys.add(key);   // count what THIS fetch pulled
                this._armContactsWatchdog();   // got a contact — keep the stream alive
            }
            return;
        }
        if (pushCode === 0x04 && this._contactsReceiving) {
            // "Clear data" has taken those that had come before it: all of them
            // again. (Not earlier, as the radio sends one list at a time.)
            if (this._contactsCleared) {
                this._contactsReceiving = false;
                this.sendGetContacts().catch(() => {});
                return;
            }
            // (Another program's list says nothing about ours.)
            if (payload.length >= 5 && this._contactsFetchActive)
                this.contacts.synced(this._selfPubKey, (payload[1] | (payload[2]<<8) | (payload[3]<<16) | (payload[4]<<24)) >>> 0);
            this._contactsReceiving = false;
            this._contactsRetries = 0;
            this._contactsFetchActive = false;
            this._setContactsLoading(false);
            this.contacts.schedulePersist();   // full list received → persist with the new sync marker
            this._contactsSynced = true;
            if (this.conn.mode === 'companion') this._onCompanionReady();
            this._updateContactsCount();
            this._lastColKey = null; // force column header redraw with names
            this._renderMsgTable();
            this._renderRepTable();
            this._scheduleChartRender();
            this._updateShowAllBtn();
            return;
        }
        // PUSH_CODE_NEW_ADVERT = 0x8A — device heard an advert from a node not yet in contacts
        if (pushCode === 0x8a) { this._parseContact(payload); return; }

        // The rest are packets, stamped with a position as they are processed.
        // When it is the radio's and the last reading is too old, the packet
        // waits a moment for a new one (see device-position.js).
        if (this._collecting && this._locSource === 'device' && PACKET_PUSHES.has(pushCode)
            && this.devicePos.hold(payload)) return;
        this._handlePacketFrame(payload);
    }

    // A frame with a received packet; `at` = when it arrived, if not just now.
    _handlePacketFrame(payload, at = Date.now()) {
        const pushCode = payload[0];
        // PUSH_CODE_CONTROL_DATA (0x8E) may carry a DISCOVER_RESP (ctl_type 0x9X)
        // Format: [0x8E, snr*4, rssi, path_len, ctl_type, ...payload]
        if (pushCode === 0x8e && payload.length >= 5 && (payload[4] & 0xF0) === 0x90) {
            this._handleDiscoverResp(payload, at);
            return;
        }
        if (pushCode === 0x89) { this._handleTracePush(payload, at); return; }
        // Every packet the radio hears comes as 0x88, whole. (0x80, 0x84 and the
        // rest of 0x8e repeat something of one, without its header.)
        if (pushCode !== 0x88) return;
        const loraPacket = payload.slice(3);
        if (loraPacket.length === 0) return;

        const snr  = (payload[1] > 127 ? payload[1] - 256 : payload[1]) / 4;
        const rssi = rssiOf(payload[2]);

        try {
            const rawHex = this._bufferToHex(loraPacket.buffer);
            const packet = MeshCoreDecoder.decode(rawHex);
            if (!packet.isValid) return;
            // A trace that has reached its end. Its path holds the SNR of every
            // hop but the last one, which is the one to us. (One that can't be read
            // doesn't tell whom we have heard.)
            const trace = packet.payloadType === 9 ? packet.payload?.decoded : null;
            if (packet.payloadType === 9 && !trace?.isValid) return;
            const ids = trace?.pathHashes ?? [];
            if (trace && packet.pathLength >= ids.length) {
                this._traceTag = parseInt(trace.traceTag, 16);
                this._ingestTrace(this._traceTag, ids, [...(trace.snrValues ?? []).slice(0, ids.length), snr], rssi, at, rawHex, packet);
                return;
            }
            this._processPacket(packet, rawHex, snr, rssi, at);
        } catch (e) { console.error('Decode error:', e); }
    }
    _ingestTrace(tag, ids, snrs, rssi, at, rawHex = null, packet = null) {
        const hash = 'TR:' + tag.toString(16).toUpperCase().padStart(8, '0');
        // The last ID = the last repeater, the one this radio heard.
        const repeater = ids.length ? ids[ids.length - 1] : 'direct';
        const meta = { pathLen: ids.length, tag, snrs };
        this._ingestPacket(hash, repeater, 'Trace', rawHex, snrs[snrs.length - 1], rssi, meta, packet, { ...this._myLocation(), timestamp: at });
    }

    // PACKET_SELF_INFO (0x05) layout: [0]=code, [1]=adv_type, [2-3]=tx powers,
    // [4-35]=pub_key, [36-39]=adv_lat, [40-43]=adv_lon (int32 LE / 1e6),
    // [45]=adv_loc_policy, [48-51]=freq kHz (uint32 LE), [52-55]=bw Hz
    // (uint32 LE), [56]=sf, [57]=cr. We read the device's own position and its
    // radio configuration (shown as a preset name in the header).
    _handleSelfInfo(payload) {
        if (payload.length < 44) return;
        // Bytes 4..35 = the companion's public key: its identity, used to keep
        // the contact-sync marker per device.
        this._selfPubKey = Array.from(payload.subarray(4, 36), b => b.toString(16).padStart(2, '0')).join('');
        // [2] = current TX power (dBm, signed), [3] = the radio's maximum.
        this._noteTxPower(payload[2] > 127 ? payload[2] - 256 : payload[2], payload[3]);
        if (this.conn.mode === 'companion') this._onCompanionReady();
        const lat = ((payload[36] | (payload[37] << 8) | (payload[38] << 16) | (payload[39] << 24)) | 0) / 1e6;
        const lon = ((payload[40] | (payload[41] << 8) | (payload[42] << 16) | (payload[43] << 24)) | 0) / 1e6;
        this._setDeviceLocation(lat, lon);
        this.devicePos.gotPosition(`${lat},${lon}`);
        this._updateLocSourceWarning();
        if (payload.length >= 58) {
            const dv = new DataView(payload.buffer, payload.byteOffset);
            const freqKhz = dv.getUint32(48, true);
            const bwKhz = dv.getUint32(52, true) / 1000;
            const sf = payload[56], cr = payload[57];
            // Sanity gate: an older firmware with a shorter/different layout
            // must not paint garbage — accept only physically plausible values.
            if (freqKhz >= 100000 && freqKhz <= 2600000
                && bwKhz >= 7 && bwKhz <= 1000 && sf >= 5 && sf <= 12 && cr >= 5 && cr <= 8) {
                this._setRadioConfig({ freqKhz, bwKhz, sf, cr });
                // The node name trails the radio fields; parse it only when
                // those passed the sanity gate (same layout confidence).
                if (payload.length > 58) {
                    try {
                        this._setDeviceNodeName(new TextDecoder().decode(payload.subarray(58)));
                    } catch (_) {}
                }
            }
        }
        this._updateDeviceLocationRefresh();
    }

    // Adopt a previously fetched preset table at startup — no network here.
    // Beneath the cache, the baked-in table in radio-presets.js keeps working
    // offline; the online list (the same API the MeshCore app and
    // config.meshcore.io load from) is consulted only by _fetchPresetsOnMiss.
    _loadCachedPresets() {
        const cached = Store.json('radioPresets', null);
        if (cached?.list) setActivePresets(cached.list);
    }

    // Refresh the preset table from the official config API — called ONLY when
    // a connected radio reports settings the active table doesn't recognise
    // (fetch-on-miss). Most radios match the built-in/cached table, so most
    // installs never make this request at all (keeps the app friendly to
    // offline/F-Droid use); a genuinely new community preset is picked up the
    // first time a radio using it connects. At most one attempt per app session
    // AND per 24 h (persisted, success or not), so a dead API isn't hammered.
    async _fetchPresetsOnMiss() {
        if (this._presetFetchStarted) return;
        const cached = Store.json('radioPresets', null);
        if (cached && Date.now() - (cached.tryAt || cached.at || 0) < 24 * 3600 * 1000) return;
        this._presetFetchStarted = true;
        Store.set('radioPresets', JSON.stringify({ ...(cached || {}), tryAt: Date.now() }));
        try {
            const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
                ? AbortSignal.timeout(10000) : undefined;   // older WebViews lack .timeout
            const res = await fetch(PRESETS_CONFIG_URL, { signal });
            if (!res.ok) return;
            const list = parseApiPresets(await res.json());
            if (!list) return;
            Store.set('radioPresets', JSON.stringify({ at: Date.now(), tryAt: Date.now(), list }));
            setActivePresets(list);
            // Re-run the remembered config through the matcher — the whole point
            // of the fetch was that it didn't match the old table.
            const cfg = this._radioConfig;
            if (cfg) { this._radioConfig = null; this._setRadioConfig(cfg); }
        } catch (_) { /* offline / API down — fallback table stays active */ }
    }

    // Remember the connected device's radio configuration and show it in the
    // header — as the matching MeshCore preset name(s) when the community
    // preset table recognises it, else as the raw parameters. Cleared on
    // disconnect. `cfg` = { freqKhz, bwKhz, sf, cr }.
    _setRadioConfig(cfg) {
        const prev = this._radioConfig;
        if (prev && cfg && prev.freqKhz === cfg.freqKhz && prev.bwKhz === cfg.bwKhz
            && prev.sf === cfg.sf && prev.cr === cfg.cr) return;   // unchanged (1 Hz poll)
        this._radioConfig = cfg;
        const el = document.getElementById('radioPreset');
        if (!el) return;
        if (!cfg) { el.classList.add('hidden'); el.textContent = ''; return; }
        const raw = formatRadioConfig(cfg);
        const titles = matchRadioPreset(cfg);
        // Unknown settings → maybe the community preset list gained an entry
        // since this build/cache; consult the online list (guarded, at most
        // once a day). On success it re-runs this method with the new table.
        if (!titles.length) this._fetchPresetsOnMiss();
        el.textContent = titles.length ? `📻 ${titles.join(' / ')}` : `📻 ${raw}`;
        el.title = titles.length
            ? `Radio preset: ${titles.join(' / ')} (${raw})`
            : `Radio settings: ${raw} — matches no known MeshCore preset`;
        el.classList.toggle('radio-preset-custom', !titles.length);
        el.classList.remove('hidden');
    }

    // Periodically re-read the device's own position while the user is watching
    // its 3D-map marker. SELF_INFO always reports the device's LIVE sensor
    // position (sensors.node_lat), so for a companion with onboard GPS this keeps
    // moving even when its advert_loc_policy is 'none' — that policy only governs
    // what goes into adverts, NOT whether GPS is running. Re-issuing APP_START
    // pulls the fresh position; its SELF_INFO reply updates the marker.
    //
    // We deliberately do NOT gate on advert_loc_policy === 'share': that wrongly
    // excluded GPS devices that simply don't advertise their location, so we'd
    // read the position once at connect and never again — which is why only
    // reconnecting refreshed it. The poll is cheap, so we run it for any
    // connected companion with the marker shown. A device with no GPS just keeps
    // reporting the same coordinates, which is harmless.
    //
    // This method is called both on marker/connection changes AND from
    // _handleSelfInfo (every poll reply), so it must be idempotent: if the timer
    // is already running we leave it alone. Otherwise the immediate poll() below
    // would re-fire on every SELF_INFO reply, turning the interval into a tight
    // reply-driven loop that hammers the device. We refresh once per second; the
    // device's GPS updates at ~1 Hz and the round-trip is tiny (~90 bytes), so
    // this is negligible BT load. Gated purely on the (default-off) device marker
    // — turning it on is the user opting in.
    _updateDeviceLocationRefresh() {
        const wants = this.conn.mode === 'companion'
            && (this._showDeviceMarker || this._locSource === 'device');
        if (!wants) {
            clearInterval(this._deviceRefreshTimer);
            this._deviceRefreshTimer = null;
            return;
        }
        if (this._deviceRefreshTimer) return;   // already polling — don't restart or double-poll
        this.devicePos.ask();                          // refresh now so toggling the marker updates immediately
        // With the page hidden, every fifth turn will do: a packet that finds
        // the last reading too old asks for a new one (DevicePosition.hold).
        let turn = 0;
        this._deviceRefreshTimer = setInterval(() => {
            if (!document.hidden || ++turn % 5 === 0) this.devicePos.ask();
        }, 1000);
    }

    // Record the connected device's own configured position and place it on the
    // 3D map. lat/lon of 0,0 (or null) means unset / unsupported → clear it. The
    // zero-zero convention matches how contacts and adverts mark "no position".
    _setDeviceLocation(lat, lon) {
        const has = lat != null && lon != null && !(lat === 0 && lon === 0);
        this.signalMap?.setDeviceLocation(has ? lat : null, has ? lon : null);
    }


    _handleDiscoverResp(payload, at) {
        // Outer 0x8E header: [code, snr*4, rssi, path_len]
        // Inner control_data: [0x9X (X=adv_type), snr_remote, tag(4 LE), pub_key (32 or 8)]
        const ourSnrByte = payload[1];
        const ourSnr  = (ourSnrByte > 127 ? ourSnrByte - 256 : ourSnrByte) / 4;
        const ourRssi = rssiOf(payload[2]);
        const pathLen = payload[3];
        const ctlType = payload[4];
        const advType = ctlType & 0x0F;
        const remoteSnrByte = payload[5];
        const tag = (payload[6] | (payload[7] << 8) | (payload[8] << 16) | (payload[9] << 24)) >>> 0;
        // How well the node has heard the question: ours. An answer to somebody
        // else's says how it hears them, and only its reception here counts.
        const tagKnown = !!this._discoverTags?.has(tag);
        const remoteSnr = tagKnown ? (remoteSnrByte > 127 ? remoteSnrByte - 256 : remoteSnrByte) / 4 : undefined;
        const pubKeyLen = payload.length - 10;
        if (pubKeyLen !== 32 && pubKeyLen !== 8) return;
        const pubKey = payload.slice(10, 10 + pubKeyLen);

        const TYPE_NAMES = { 1: 'Chat', 2: 'Repeater', 3: 'RoomSrv', 4: 'Sensor' };
        const typeName = TYPE_NAMES[advType] ?? `Adv${advType}`;
        const pubKeyHex = Array.from(pubKey.slice(0, 3))
            .map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
        const pubKeyFull = pubKeyLen === 32
            ? Array.from(pubKey).map(b => b.toString(16).padStart(2, '0')).join('')
            : null;
        const adHash = 'AD:' + pubKeyHex;
        const existing = this.model.recentGet(adHash);
        const nodeName = existing?.meta?.name ?? null;
        const meta = {
            name: nodeName,
            advType,
            pubKeyHex,
            pubKeyFull: pubKeyFull ?? existing?.meta?.pubKeyFull ?? null,
            remoteSnr,
            tag,
            tagKnown,
        };

        // Like the paired DSC row (dropped by _ingestPacket while stopped), the
        // sent SNR is recorded only while collecting.
        const now = at;
        const here = this._myLocation();
        if (this._collecting && tagKnown) {
            // Record uplink SNR in the Sent SNR History chart and 3D map. Persist the
            // capture position too, so the map can show outgoing SNR from disk
            // (clustered, surviving reload/export) the same way it shows incoming.
            const sentLoc = here.lat != null ? here : null;
            // Canonicalise the column so the live star shares the exact column key
            // the table/other charts use (and that disk-loaded sent points resolve to
            // via _resolveColReadonly). Using the raw prefix could select a
            // non-existent column on click. The stored rawId stays raw (resolved on
            // read). The paired DSC ingest below resolves the same key.
            const sentCol = this.columns.resolve(pubKeyHex);
            this._sentSnrHistory.push({ time: now, snr: remoteSnr, col: sentCol, label: nodeName ?? pubKeyHex, lat: sentLoc?.lat ?? null, lon: sentLoc?.lon ?? null });
            this.model.bufferSent({ time: now, snr: remoteSnr, rawId: pubKeyHex, label: nodeName ?? pubKeyHex, lat: sentLoc?.lat ?? null, lon: sentLoc?.lon ?? null });
            this._scheduleChartRender();
            if (sentLoc) {
                this.signalMap.addSentSnrPacket({ lat: sentLoc.lat, lon: sentLoc.lon, snr: remoteSnr, col: sentCol, time: now, rawId: pubKeyHex });
            }
        }

        // Each DSC response → new row in Received Packets, at the time it arrived.
        // Column = the responding node's pub key prefix so all its DSC responses share one column.
        // Unique across sessions: the counter restarts at 0 on every launch and
        // clear, so a plain 'DSC:<n>' collided with the DSC:1… rows of a resumed
        // or imported session — the disk merge kept the OLD row's time and meta,
        // and the new node's name / key were lost.
        const dscHash = 'DSC:' + Date.now().toString(36) + '-' + (++this._dscSeq);
        const rawHex = Array.from(payload).map(b => b.toString(16).padStart(2, '0')).join('');
        this._ingestPacket(dscHash, pubKeyHex, typeName + ' DSC', rawHex, ourSnr, ourRssi, meta, null, { remoteSnr, ...here, timestamp: at });
    }

    // PUSH_CODE_TRACE_DATA layout: [0]=0x89, [1]=reserved, [2]=path_len (bytes
    // of path hashes), [3]=flags (bits 0-1: hash size = 1 << n, firmware
    // v1.11+), [4-7]=tag, [8-11]=auth, then the path hashes, one SNR byte per
    // hop (signed, ×4) and a final SNR (the last hop as heard by this radio).
    _handleTracePush(payload, at) {
        if (payload.length < 12) return;
        const pathLen = payload[2];
        const hashSize = 1 << (payload[3] & 0x03);
        const hops = pathLen >> (payload[3] & 0x03);
        const tag = ((payload[4]) | (payload[5]<<8) | (payload[6]<<16) | (payload[7]<<24)) >>> 0;
        if (payload.length < 12 + pathLen + hops + 1) return;
        const snrs = [];
        for (let i = 0; i <= hops; i++) {
            const b = payload[12 + pathLen + i];
            snrs.push((b > 127 ? b - 256 : b) / 4);
        }
        const ids = [];
        for (let i = 0; i < hops; i++) {
            ids.push(Array.from(payload.subarray(12 + i * hashSize, 12 + (i + 1) * hashSize),
                b => b.toString(16).padStart(2, '0')).join('').toUpperCase());
        }
        // (As a rule its packet came right before, with more in it.)
        if (this._traceTag !== tag) this._ingestTrace(tag, ids, snrs, null, at);
        this._traceTag = null;
        this._traceWaiters?.get(tag)?.({ ids, snrs });
    }

    _bufferToHex(buffer) {
        return Array.from(new Uint8Array(buffer))
            .map(b => b.toString(16).padStart(2, '0'))
            .join('');
    }

    _processPacket(packet, rawHex, snr, rssi, at) {
        const payloadRaw = packet.payload?.raw;
        const hash = payloadRaw ? this._hashPayload(payloadRaw) : packet.messageHash;
        const repeater = this._extractRepeater(packet);
        const type = [
            Utils.getRouteTypeName(packet.routeType),
            Utils.getPayloadTypeName(packet.payloadType),
        ].filter(Boolean).join(' ');

        const path = packet.path || [];
        const pathLen = packet.pathLength ?? path.length;   // path is null for traces (SNR bytes)
        const firstItem = pathLen > 0 ? path[0] : null;
        const firstItemBytes = firstItem != null ? firstItem.length / 2 : 0;
        const pathItemBytes = packet.pathHashSize ?? firstItemBytes;

        const p = packet.payload?.decoded;
        const meta = { pathLen, pathItemBytes, totalBytes: packet.totalBytes };
        if (p) {
            // GroupTextPayload: decrypted only present when channel key is available
            const dec = p.decrypted;
            if (dec?.message != null) meta.text   = String(dec.message);
            if (dec?.sender  != null) meta.sender = String(dec.sender);
            // AdvertPayload: name lives inside appData
            if (p.appData?.name != null) meta.name = String(p.appData.name);
            // public key (advert)
            const lk = p.publicKey ?? p.pubKey ?? p.linkKey ?? p.key ?? null;
            if (lk != null) meta.linkKey = String(lk);
        }

        this._ingestContactFromPacket(packet);

        if (hash && repeater) {
            this._ingestPacket(hash, repeater, type, rawHex, snr, rssi, meta, packet, { ...this._myLocation(), timestamp: at });
        }
    }

    // `receivedAt` is given for a packet from an imported file. If its advert is
    // older than what is known, it only fills the gaps: by our clock (`knownAt`:
    // when the advert came, or the file was written), or by the clock of the node
    // for what the contact list of a radio says.
    _ingestContactFromPacket(packet, receivedAt = null) {
        const p = packet?.payload?.decoded;
        if (packet?.payloadType !== 4 || !p?.isValid || !p?.publicKey) return;
        const pubKeyFullHex = String(p.publicKey).toLowerCase();
        const advName = p.appData?.name ?? null;
        const advType = p.appData?.deviceRole ?? null;
        const lat = p.appData?.hasLocation ? (p.appData.location?.latitude ?? 0) : 0;
        const lon = p.appData?.hasLocation ? (p.appData.location?.longitude ?? 0) : 0;
        const lastAdvert = Number(p.timestamp) || 0;   // in seconds, by the clock of the node
        const existing = this.contacts.get(pubKeyFullHex);
        const older = existing && receivedAt != null && (existing.knownAt ? receivedAt <= existing.knownAt : lastAdvert <= existing.lastAdvert);
        const pick = (now, known) => (older ? known || now : now || known);
        this.contacts.put({
            name: pick(advName, existing?.name) || null,
            type: advType ?? existing?.type ?? null,
            lat: pick(lat, existing?.lat) || 0,
            lon: pick(lon, existing?.lon) || 0,
            lastAdvert: pick(lastAdvert, existing?.lastAdvert) || 0,
            lastmod: existing?.lastmod || 0,
            knownAt: older ? existing.knownAt : receivedAt ?? Date.now(),
            pubKeyFullHex,
        });
    }

    // Safe for both text content and quoted attribute values (the result is
    // also interpolated into title="…" / data-*="…").
    _escHtml(s) {
        return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
            .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
    }

    _hashPayload(str) {
        // Two independent FNV-1a passes → 16 hex chars
        let h1 = 0x811c9dc5, h2 = 0xdeadbeef;
        for (let i = 0; i < str.length; i++) {
            const c = str.charCodeAt(i);
            h1 ^= c; h1 = Math.imul(h1, 0x01000193);
            h2 ^= c; h2 = Math.imul(h2, 0x01000193) ^ (h2 >>> 5);
        }
        return [h1, h2].map(h => (h >>> 0).toString(16).padStart(8, '0')).join('').toUpperCase();
    }

    // "Zero-stuffed" (vycpaný nulami): the raw frame BEGINS with a long run of
    // zero bytes. Real MeshCore traffic can't look like that — encrypted
    // payloads make >=8 leading zero bytes statistically impossible, and the
    // legitimate structural zeros (zero transport codes, an advert's 0,0
    // position) all stay shorter. Yet such frames decode as structurally
    // "valid" (header 0x00 parses as TransportFlood Request), so nothing else
    // flags them. Real captures show them as a distinct population with
    // word-aligned zero prefixes — an RX artefact or a foreign transmitter on
    // the same radio settings. Threshold 8 keeps every legitimate pattern out.
    _zeroStuffedBytes(hex) {
        if (!hex) return 0;
        let n = 0;
        while (n * 2 + 1 < hex.length && hex[n * 2] === '0' && hex[n * 2 + 1] === '0') n++;
        return n;
    }

    _isZeroStuffed(hex) { return this._zeroStuffedBytes(hex) >= 8; }

    _extractRepeater(packet) {
        // Trace packets (payloadType 9) are the one case where the header `path`
        // field does NOT hold node IDs: it holds one per-hop SNR byte
        // (signed / 4 = dB). The real traversed node hashes live in
        // payload.decoded.pathHashes, so for traces that is the only correct
        // source of the last repeater (empty = a 0-hop/direct trace).
        if (packet.payloadType === 9) {
            // They are the whole way the trace is to go; as many repeaters have
            // sent it on so far as there are SNRs.
            const hops = packet.payload?.decoded?.pathHashes ?? [];
            const done = Math.min(packet.pathLength ?? hops.length, hops.length);
            return done ? (hops[done - 1] || 'unknown') : 'direct';
        }
        // Any other packet that isn't flooded carries the repeaters it still has
        // to go through: each one takes itself off before it sends the packet on,
        // so nothing in it tells whom we have heard. Useless for coverage — drop it.
        const routeName = Utils.getRouteTypeName(packet.routeType) || '';
        if (!/Flood/i.test(routeName)) return null;
        // The header path accumulates forwarder hashes as the packet floods, so
        // its last element is the last repeater, and an empty one proves that the
        // packet was heard at first hop = direct RF. NOTE: Path
        // payloads (type 8) also expose payload.decoded.pathHashes, but it is
        // meaningless — the real PATH body is "dest/src hashes, MAC, encrypted
        // (path, extra)", and the decoder misreads that ciphertext as a
        // plaintext path (often erroring on a reserved hash-size bit pattern).
        // The header path is plaintext and stays valid regardless, so use it.
        return packet.path?.length ? (packet.path[packet.path.length - 1] || 'unknown') : 'direct';
    }

    // --- Node ID prefix resolution ---
    // Path IDs can be 1/2/3-byte truncations of full 4-byte node IDs.
    // The first ID seen wins as the column key; all compatible refinements
    // (longer or shorter prefixes that share its bytes) merge into it.

    idPrecision(id) { return ColumnKey.idPrecision(id); }
    idSuffix(id, bytes) { return ColumnKey.idSuffix(id, bytes); }

    // Resolve `rawId` to a column, creating/promoting/splitting/merging columns
    // as needed. The DECISION lives in the pure ColumnKey.resolveColumn (unit-
    // tested); this shell applies the side-effect events it returns to migrate
    // the real data (columns, stats, the recent window, chart/map/table). Applying the
    // events after the decision is equivalent to the old interleaving: the
    // decision reads only the column list + stored minPrecision (before any
    // mutation), so the deferred migrations don't change it.

    // ColumnModel split hook: move entries that came in at a shorter precision
    // (= ambiguous at the column's current label) into the collision key,
    // leaving the specifically-matched entries in place.
    _onColumnSplit(existingCol, collisionKey, existingPrec) {
        // Ambiguous is only what fits all of them: 5E does, 5E12 can only be 5E1234, not 5E99.
        const ambiguous = rawId => {
            const prec = rawId ? this.idPrecision(rawId) : existingPrec;
            return prec < existingPrec
                && collisionKey.split('/').every(id => this.idSuffix(id, prec) === this.idSuffix(rawId, prec));
        };
        // recent window: per (hash, repeater) entry
        for (const [, data] of this.model.recentEntries()) {
            const entry = data.repeaters.get(existingCol);
            if (!entry) continue;
            if (ambiguous(entry.rawId)) {
                data.repeaters.delete(existingCol);
                // If the collision already has an entry for this hash, keep
                // the newer one (Map.set overwrites — fine for our purposes).
                data.repeaters.set(collisionKey, entry);
            }
        }

        // The loaded table page (disk snapshot) — same rule.
        this.table.splitColumn(existingCol, collisionKey, ambiguous);

        // chartPoints: per packet
        for (const p of this.chartPoints) {
            if (p.col === existingCol && ambiguous(p.rawId)) p.col = collisionKey;
        }

        // 3D map
        this.signalMap?.splitPoints?.(existingCol, rawId => (ambiguous(rawId) ? collisionKey : null));

        // Open detail rows in the message table — flip those that should follow
        this.msgTableBody?.querySelectorAll('tr.detail-row').forEach(tr => {
            if (tr.dataset.col !== existingCol) return;
            // Detail row doesn't know its rawId — safest is to drop the detail
            tr.dataset.col = '';
        });

        // Recompute aggregate stats for both columns. That only sees the
        // RAM-window chartPoints, so on a long session it collapses the split
        // columns' totals. Re-widen both from the disk chart base afterwards.
        const shown = this._shownCols();
        for (const col of [existingCol, collisionKey]) this.columns.recomputeFromPoints(col, this.chartPoints, shown.has(col));
        this._restoreRepStatsFromBase();
        this._markersChanged();
        this._repaginateIfNarrowChanged(this.table.nextPage);
    }


    // ColumnModel rename hook: retag the views that key data by column.
    _onColumnRename(oldKey, newKey) {
        for (const data of this.model.recentValues()) {
            const e = data.repeaters.get(oldKey);
            if (!e) continue;
            data.repeaters.delete(oldKey);
            // Both keys on one packet → keep the strongest reception, the
            // table's per-(packet, column) invariant.
            const cur = data.repeaters.get(newKey);
            if (!cur || (e.rssi != null && (cur.rssi == null || e.rssi > cur.rssi))) data.repeaters.set(newKey, e);
        }
        this.table.renameColumn(oldKey, newKey);
        for (const p of this.chartPoints) {
            if (p.col === oldKey) p.col = newKey;
        }
        for (const p of this._sentSnrHistory) if (p.col === oldKey) p.col = newKey;
        this.charts?.renameCol(oldKey, newKey);
        if (this.selection.col === oldKey) this.selection.select(newKey);
        this.msgTableBody?.querySelectorAll('tr.detail-row').forEach(tr => {
            if (tr.dataset.col === oldKey) tr.dataset.col = newKey;
        });
        this.signalMap?.renameCol?.(oldKey, newKey);
        this._markersChanged();
        this._repaginateIfNarrowChanged(this.table.nextPage);
    }

    displayId(id) {
        if (id === 'direct' || id === 'unknown') return id;
        if (id.includes('/')) return id.split('/').map(p => this.displayId(p)).join('/');
        const num = parseInt(id, 16);
        if (isNaN(num)) return id;
        if (num === 0) return '00';
        let h = num.toString(16).toUpperCase();
        if (h.length % 2 !== 0) h = '0' + h;
        return h;
    }

    // --- Data ingestion ---

    _isAtPageBottom() {
        const margin = 80;
        const height = document.documentElement.scrollHeight;   // (not that of <body>, which is scaled)
        if (height <= window.innerHeight + margin) return false;
        return window.scrollY + window.innerHeight >= height - margin;
    }

    // Warn next to the "Packet position from" setting while packets are being
    // captured but the chosen source has no current position — they'd silently
    // land off the 3D map. For the radio's position it also says what is known
    // about its GPS. Re-evaluated by the 2 s tick (position/collecting changes)
    // and immediately on a source switch or news about the GPS.
    _updateLocSourceWarning() {
        const el = document.getElementById('locSourceWarn');
        if (!el) return;
        const note = this._collecting ? this._positionNote() : null;
        el.classList.toggle('hidden', !note);
        if (note) {
            el.querySelector('.loc-source-text').textContent = note.text;
            el.classList.toggle('loc-source-info', !note.warn);
            // Tap opens the explanation via the help-tip system (see
            // _initHelpSystem) — the title attribute alone would be
            // desktop-hover only, invisible on a phone. Only the embedded ?
            // icon opens the tip — consistent with every other setting; the
            // text itself is not a tap target.
            el.querySelector('.help-icon')?.setAttribute('data-help', note.help);
            el.title = !note.warn ? ''
                : `Packets are being captured WITHOUT a position: ${note.why}. They will not appear on the 3D map.`;
        }
    }

    // What to say about the position packets are getting: { text, warn, help,
    // why }, null = nothing. A `warn` note means that they get none.
    _positionNote() {
        const { lat, lon } = this._myLocation();
        const known = lat != null && lon != null;
        if (this._locSource === 'device') {
            const gps = gpsNote(this._gpsStatus());
            if (gps?.warn) return { ...gps, why: 'the radio\'s GPS has no current fix' };
            return known ? gps : { text: '⚠ no position', warn: true, help: 'loc-warn-device',
                why: 'the connected MeshCore device reports none (no GPS fix, no configured position)' };
        }
        return known ? null : { text: '⚠ no position', why: 'the 3D map, which finds it, isn\'t available here',
            ...this.signalMap?.phonePositionNote(), warn: true, help: 'loc-warn-phone' };
    }

    // The capture position as { lat, lon } (null fields when unknown), to
    // stamp onto a freshly received live packet. This is the single point that
    // decides WHERE that position comes from (the "Packet position" map
    // setting): the phone/browser GPS watch living in the 3D map, or the
    // position the connected MeshCore device itself reports (kept fresh by
    // devicePos). Neither if it is outdated: that is where the phone or the
    // radio was some time ago.
    _myLocation() {
        const device = this._locSource === 'device';
        const l = !device ? this.signalMap?.currentLocation()
            : isGpsStale(this._gpsStatus()) ? null
            : this.signalMap?.deviceLocation();
        return { lat: l?.lat ?? null, lon: l?.lon ?? null };
    }

    // Fold one observation into the per-repeater running stats (RX count, max/last
    // SNR & RSSI, last-seen, and the finest id precision seen for this column).

    // Every packet observation enters the app here. `opts.source` names where
    // it came from — the flags each source implies are derived in ONE place
    // below, instead of callers picking from a matrix of booleans:
    //   'live'   — a connected device heard it now (default);
    //   'debug'  — the debug injector: like live, but bypasses the Stop gate;
    //   'import' — a CSV row: counted and persisted, no live-UI/sound path;
    //   'replay' — startup replay from disk: like import, but nothing is
    //              written back (it all CAME from disk).
    // Other opts: timestamp (import/replay carry the stored time, a companion's
    // packet its arrival — it may have waited, see device-position.js), lat/lon
    // (capture position), remoteSnr (uplink SNR from a DSC response).
    _ingestPacket(hash, repeater, type, rawHex, snr, rssi, meta = {}, packet = null, opts = {}) {
        const source = opts.source ?? 'live';
        const live = source === 'live' || source === 'debug';  // drives UI/sound/live counters
        const replaying = source === 'replay';
        if (!this._collecting && source === 'live') return;
        const wasAtBottom = live && !document.hidden && this._isAtPageBottom();
        this.totalRxCount++;
        if (live) this._unsavedRxCount++;
        const now = opts.timestamp ?? Date.now();
        if (now > this._lastDataTime) this._lastDataTime = now;
        if (live) this._rxTimestamps.push(now);
        const isNewHash = !this.model.recentHas(hash);
        const prevColCount = this.columns.count;
        const canonicalKey = this.columns.resolve(repeater);

        // Position is supplied by the caller, never fetched here: live handlers
        // stamp the current GPS fix (_myLocation), replay/import carry the stored
        // one. A packet with no position (e.g. captured before location was on)
        // arrives as null and STAYS null — it can never silently acquire the
        // current location, so it's correctly omitted from the 3D map.
        const loc = opts.lat != null ? { lat: opts.lat, lon: opts.lon } : null;
        const repEntry = { snr, rssi, packet, rawHex, rawId: repeater, time: now };
        if (loc) { repEntry.lat = loc.lat; repEntry.lon = loc.lon; }
        if (opts.remoteSnr != null) repEntry.remoteSnr = opts.remoteSnr;

        if (isNewHash) {
            this.model.recentSet(hash, {
                repeaters: new Map([[canonicalKey, repEntry]]),
                firstSeen: now,
                lastSeen: now,
                insertOrder: ++this.hashCounter,
                type,
                rawHex,
                meta,
                packet,
            });
        } else {
            const data = this.model.recentGet(hash);
            // No import-level dedup here: _importCsvFiles already skips rows
            // that are on disk (keyed hash|rawId|time), so a same-(hash,
            // repeater) row at a DIFFERENT time is a real second reception.
            // Skipping it made Total RX disagree with what was stored and a
            // re-export come out smaller than the file just imported; the
            // strongest-RSSI merge below keeps the representative correct.
            if (now > data.lastSeen) data.lastSeen = now;   // an imported older row must not rewind it
            if (now < data.firstSeen) data.firstSeen = now; // …but may move the first sighting earlier
            // Keep the strongest-RSSI observation per (packet, repeater), matching
            // the disk grid/page representative so the table cell reads the same
            // value in every Display window.
            const prevRep = data.repeaters.get(canonicalKey);
            if (!prevRep || (rssi != null && (prevRep.rssi == null || rssi > prevRep.rssi))) {
                data.repeaters.set(canonicalKey, repEntry);
            }
        }

        this.columns.noteObservation(canonicalKey, repeater, now, snr, rssi);
        // Persist this observation (rawHex is per-path, so it lives per-obs)
        // BEFORE the chart/map caches see it: an upsert can start a cache
        // rebuild that flushes the store and scans the disk, which must
        // already include this packet. Skipped only while replaying from disk
        // to avoid writing it back.
        if (!replaying) this._ingestToStore({ now, hash, repeater, rawHex, snr, rssi, meta, type, loc, remoteSnr: opts.remoteSnr }, isNewHash);
        if (snr != null || rssi != null) {
            this.chartPoints.push({ time: now, rssi, snr, col: canonicalKey, rawId: repeater, type, hash });
            // Fold it into the chart bucket cache so the charts show it without a
            // disk re-query. Replay/import skip this — they end with a full disk
            // rebuild of the layers anyway.
            if (live && this.model.opened) {
                this.charts.upsert(now, snr, rssi, repeater, type, hash);
            }
        }
        if (loc) {
            this.signalMap?.addPacket({ lat: loc.lat, lon: loc.lon, rssi, snr, col: canonicalKey, time: now, rawId: repeater });
            // Fold it into the RAM map-cell cache so the wide view shows it
            // immediately, no disk rescan. Replay/import skip this — they end
            // with a full disk rebuild of the layers anyway.
            if (live && this.model.opened) {
                this.mapCache.upsert({ lat: loc.lat, lon: loc.lon, snr, rssi, time: now, rawId: repeater });
            }
        }


        if (!live) return;

        // Heavy DOM work (both tables + stats) is coalesced so a busy mesh
        // doesn't rebuild them on every packet and starve the 3D-map frame loop.
        // The cells to flash and a pending "scroll to bottom" are remembered and
        // applied by the coalesced pass.
        if (!document.hidden) (this._flashPending ??= new Set()).add(hash + '|' + canonicalKey);
        this._scheduleLiveRender(wasAtBottom);
        this._scheduleChartRender();
        const matchesRepFilter = !this.selection.filterActive || this.selection.matchesFilter(canonicalKey);

        // Keep the table pager's page count current without a disk count() —
        // replay/import end with an authoritative _loadTablePage instead (and
        // never reach this point).
        if (this.model.opened) {
            // (Its time may be before that of the page: it has waited for a
            // position, or the clock has been set back.)
            this.table.rewindCacheAt(now - 1);
            this.table.noteIngest(hash, canonicalKey, isNewHash);
        }

        // Sound stays immediate (cheap, and its timing matters).
        const data = this.model.recentGet(hash);
        const filterText = this._msgFilter.toLowerCase().trim();
        const matchesMsgFilter = !filterText || this._rowMatchesFilter(data, filterText);
        if (matchesMsgFilter && matchesRepFilter) this._playRxSound(snr, isNewHash);
        this._updateEmptyState();
    }

    // Coalesce the per-packet table/stats render to ~7×/s. Rebuilding both
    // tables on every packet (a busy mesh is many per second) saturates the main
    // thread and makes the 3D map stutter while panning during capture.
    // A table drawn anew swallows the click if a mouse button is being pressed on
    // it, and forgets what has been marked in an opened packet to be copied. So
    // drawing waits: for the click, and for half a minute after the marking.
    _tablesHeld() {
        const now = performance.now();
        if (this._tablePressed != null && now - this._tablePressed < 1000) return true;
        if (this._markedAt == null || now - this._markedAt > 30000) return false;
        const marked = document.getSelection();
        return !!marked && !marked.isCollapsed
            && [marked.anchorNode, marked.focusNode].some(n => (n?.closest ? n : n?.parentElement)?.closest('tr.detail-row'));
    }

    // Draw both after something that the user hasn't done.
    _redrawTables() {
        if (this._tablesHeld()) { this._scheduleLiveRender(); return; }
        this._renderRepTable();
        this._renderMsgTable();
    }

    _scheduleLiveRender(wasAtBottom = false) {
        if (this._skipDrawing()) return;
        if (wasAtBottom) this._bottomAt = window.scrollY;
        if (this._liveRenderTimer) return;
        const since = performance.now() - (this._lastLiveRender || 0);
        const draw = () => {
            if (this._tablesHeld()) { this._liveRenderTimer = setTimeout(draw, 100); return; }
            // (The user may have scrolled up from the end of the page meanwhile.)
            const toBottom = this._bottomAt != null && (window.scrollY > this._bottomAt - 2 || this._isAtPageBottom());
            this._bottomAt = null;
            this._liveRenderTimer = null;
            this._lastLiveRender = performance.now();
            this._sortColumns();
            this._renderRepTable();
            this._renderMsgTable();
            this._refreshTablePager();   // page count is maintained in RAM at ingest
            this._updateStats();
            // Flash the cells that received new values since the last render.
            if (this._flashPending && this._flashPending.size) {
                for (const key of this._flashPending) {
                    const sep = key.lastIndexOf('|');
                    const h = key.slice(0, sep), c = key.slice(sep + 1);
                    this.msgTableBody?.querySelectorAll(`[data-hash="${h}"][data-col="${c}"]`).forEach(el => {
                        el.classList.remove('cell-flash');
                        void el.offsetWidth;   // restart the animation
                        el.classList.add('cell-flash');
                    });
                }
                this._flashPending.clear();
            }
            this._checkTableOverflow(false);
            if (toBottom) requestAnimationFrame(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
        };
        this._liveRenderTimer = setTimeout(draw, Math.max(0, 150 - since));
    }

    // --- Column management ---

    _sortColumns() {
        // Key #1 (recentCount) scans all of chartPoints (up to the whole RAM
        // window — thousands of points), but this runs ~7×/s during capture and
        // the 5-min window shifts slowly. Recompute at most ~1×/s and reuse it
        // across the intervening render sorts; column order lagging by up to a
        // second is imperceptible, and while data is arriving the next tick
        // refreshes it anyway.
        const now = Date.now();
        if (!this._recentCountCache || now - this._recentCountAt >= 1000) {
            const cutoff = now - 5 * 60 * 1000;
            const rc = new Map();
            for (const p of this.chartPoints) {
                if (p.time >= cutoff) rc.set(p.col, (rc.get(p.col) ?? 0) + 1);
            }
            this._recentCountCache = rc;
            this._recentCountAt = now;
        }
        const recentCount = this._recentCountCache;
        // #2 tiebreaker: how many of the newest pageSize packets (table page
        // 0) each column appears on. Precomputed once per page-0 load in
        // _loadTablePage (not here) — this runs ~7×/s during capture, so it must
        // stay a cheap map read, not a rescan.
        this.columns.sort({ recentCount, pageCounts: this.table.firstPageColCounts });
    }

    _abbreviateType(type) {
        if (!type) return '?';
        // Show only payload type (2 chars); route type is visible from repeater columns
        const payload = [
            [/GroupText|GROUP_TEXT/,     'GT'],
            [/TextMessage|TEXT_MESSAGE/, 'TX'],
            [/Trace|TRACE/,              'TR'],
            [/AnonRequest|ANON_REQUEST/, 'AQ'],
            [/Response|RESPONSE/,        'RS'],
            [/Request|REQUEST/,          'RQ'],
            [/Private|PRIVATE/,          'PV'],
            [/Control|CONTROL/,          'CT'],
            [/Advert|ADVERT/,            'AD'],
            [/Path|PATH/,                'PT'],
            [/Ping|PING/,                'PN'],
        ];
        for (const [re, abbr] of payload) {
            if (re.test(type)) return abbr;
        }
        // Fall back to route type
        if (/Transport|TRANSPORT/.test(type)) return 'TP';
        if (/Flood|FLOOD/.test(type))         return 'FL';
        if (/Direct|DIRECT/.test(type))       return 'DR';
        if (/Broadcast|BROADCAST/.test(type)) return 'BC';
        if (/DSC/.test(type))                  return 'RD';
        if (/Repeater|REPEATER/.test(type))   return 'RP';
        return type.slice(0, 2).toUpperCase();
    }

    _checkTableOverflow(allowUpgrade) {
        const scroll = this.msgTableHead?.closest('.msg-table-scroll');
        if (!scroll) return;
        const table = scroll.querySelector('.msg-table');
        if (!table) return;
        const overflows = table.scrollWidth > scroll.clientWidth + 2;
        if (overflows && !this._useAbbreviatedTypes) {
            this._useAbbreviatedTypes = true;
            this._renderMsgTable();
        } else if (!overflows && allowUpgrade && this._useAbbreviatedTypes) {
            this._useAbbreviatedTypes = false;
            this._renderMsgTable();
        }
    }

    // --- Table rendering ---

    _renderMsgTable(flashHash = null) {
        if (!this.msgTableHead || !this.msgTableBody || this._skipDrawing()) return;

        const openDetails = new Map(
            [...this.msgTableBody.querySelectorAll('tr[id^="detail-"]:not(.detail-closing)')]
                .map(tr => [tr.id.slice(7), tr.dataset.col ?? null])
        );

        const msgFilterBar = document.getElementById('msgFilterBar');

        const filter = this._msgFilter.toLowerCase().trim();
        const cutoff = this.windows.displayCutoff();
        const narrowFn = this.selection.narrowFn();
        // Rows = the disk page snapshot plus, on page 0, the live recent-window
        // tail — merged, windowed, sorted and capped by TableCache (the one
        // place that owns the snapshot∪recent union).
        const allRows = this.table.visibleRows();

        // Show every repeater that has data within the display window (the same
        // predicate the Seen Repeaters table uses) as a column — not only those
        // with a packet on the *current page* — so columns don't appear and
        // disappear as you page through. The disk snapshot can also surface a
        // historical column not in the live model, so keep any column present in
        // this page's rows too. Empty columns sort to the end (column order
        // follows the column model, by RX count).
        const activeColsInRows = new Set(allRows.flatMap(([, data]) => [...data.repeaters.keys()]));
        const colList = [...new Set([...this.columns.list, ...activeColsInRows])];
        const inWindow = c => !cutoff || (this.columns.stats(c)?.lastSeen ?? -Infinity) >= cutoff;
        const visibleCols = colList
            .filter(c => this.selection.matchesFilter(c) && (inWindow(c) || activeColsInRows.has(c)));
        this._visibleCols = visibleCols;   // columns actually rendered (used by the
                                           // detail colspan and the filter notice)

        const msgTableEmpty = document.getElementById('msgTableEmpty');
        const msgTableScroll = this.msgTableHead?.closest('.msg-table-scroll');

        // The filter bar is hidden only while the session holds no packets at
        // all. An empty table caused by the filter itself must keep it — the
        // text filter also narrows the disk page, so a typo used to empty the
        // rows, hide the bar with the input, and leave no way to fix the filter.
        const sessionHasData = this.model.recentSize > 0 || this.table.hashCount > 0;
        if (msgFilterBar) msgFilterBar.classList.toggle('hidden', !sessionHasData && !filter);

        if (allRows.length === 0) {
            if (msgTableScroll) msgTableScroll.style.display = 'none';
            if (msgTableEmpty) {
                // Narrowed to a repeater/filter with nothing in view: say so, so
                // the empty table reads as "this selection is empty" (deselect via
                // the top-right notice, or edit the packet filter) rather than
                // "no data captured at all".
                msgTableEmpty.textContent = filter
                    ? 'No packets match the packet filter in the current display window.'
                    : narrowFn
                    ? (this.selection.col
                        ? 'No packets from this repeater in the current display window.'
                        : 'No packets match the filter in the current display window.')
                    : (cutoff ? 'No packets in the current display window.' : 'Waiting for data…');
                msgTableEmpty.classList.remove('hidden');
            }
            if (this.msgFilterCountEl) {
                this.msgFilterCountEl.textContent = filter ? `0 / ${this.table.hashCount || this.model.recentSize}` : '';
                this.msgFilterCountEl.classList.toggle('hidden', !filter);
            }
            this.msgTableHead.innerHTML = '';
            this.msgTableBody.innerHTML = '';
            this._lastColKey = null;
            return;
        }

        if (msgTableScroll) msgTableScroll.style.display = '';
        if (msgTableEmpty) msgTableEmpty.classList.add('hidden');
        let rows = filter
            ? allRows.filter(([, data]) => this._rowMatchesFilter(data, filter))
            : allRows;
        // When narrowed (filter or selection), drop rows with no data from a
        // matching repeater — matches the paged hash index, so a full page of
        // rows survives instead of mostly-hidden ones.
        if (narrowFn) {
            rows = rows.filter(([, data]) => [...data.repeaters.keys()].some(narrowFn));
        }

        this._renderMsgTableHeader(visibleCols);

        // Filter count badge: with the disk-wide index active show matches
        // across the WHOLE history, not just the visible page.
        if (this.msgFilterCountEl) {
            const show = !!filter;
            const label = (this.model.ready && this.table.textFiltered && this.table.filterTotal != null)
                ? `${this.table.filterTotal} / ${this.table.hashCount}`
                : `${rows.length} / ${allRows.length}`;
            this.msgFilterCountEl.textContent = show ? label : '';
            this.msgFilterCountEl.classList.toggle('hidden', !show);
        }

        this.msgTableBody.innerHTML = rows.map(([hash, data]) =>
            this._buildMsgRow(hash, data, visibleCols)
        ).join('');

        this._reinsertOpenDetailRows(openDetails);

        this._applyMsgTableSelection();

        if (flashHash) {
            const row = document.getElementById(`row-${flashHash}`);
            if (row) row.classList.add('row-new');
        }
    }

    // Rebuild the packet-table header (repeater columns + SNR/RSSI sub-row) only
    // when the visible columns or their names change, keyed on _lastColKey.
    _renderMsgTableHeader(visibleCols) {
        const colKey = visibleCols.map(c => c + '|' + (this.contacts.nameForCol(c) ?? '')).join(',');
        if (colKey === this._lastColKey) return;
        this._lastColKey = colKey;
        const repHeaders = visibleCols.map(r => {
            const cName = this.contacts.nameForCol(r);
            const nameTag = cName ? `<br><span class="col-contact-name">${this._escHtml(cName)}</span>` : '';
            return `<th colspan="2" class="msg-col-rep" data-col="${this._escHtml(r)}"><span class="rl-dot" style="${this._repDotStyle(r)}"></span>${this._escHtml(this.displayId(r))}${nameTag}</th>`;
        }).join('');
        const subHeaders = visibleCols.map(() =>
            `<th class="msg-sub-snr">SNR</th><th class="msg-sub-rssi">RSSI</th>`
        ).join('');
        // Indentation inside this template literal is intentionally preserved
        // byte-for-byte from the original inline version (it becomes innerHTML).
        this.msgTableHead.innerHTML = `
                <tr>
                    <th class="msg-col-rx-head" rowspan="2">RX log<span class="help-icon" data-help="msg-type">?</span></th>
                    ${repHeaders}
                </tr>
                <tr>${subHeaders}</tr>
            `;
    }

    // Re-attach detail rows that were open before a table rebuild. `openDetails`
    // maps hash → column (or null), captured before msgTableBody was replaced.
    _reinsertOpenDetailRows(openDetails) {
        for (const [hash, col] of openDetails) {
            if (!this.table.hasRow(hash)) continue;
            // Drop detail for a column that is now filtered out
            if (col && !this.selection.matchesFilter(col)) continue;
            const row = document.getElementById(`row-${hash}`);
            if (!row) continue;
            const detail = document.createElement('tr');
            detail.id = `detail-${hash}`;
            detail.className = 'detail-row';
            if (col) detail.dataset.col = col;
            detail.innerHTML = this._buildDetailRow(hash, col);
            // Suppress the open animation — this is a re-insert, not a user-triggered open
            const detailCell = detail.querySelector('.detail-cell');
            if (detailCell) detailCell.style.animation = 'none';
            row.after(detail);
            if (col) {
                this.msgTableBody.querySelectorAll(`[data-hash="${hash}"][data-col="${col}"]`)
                    .forEach(el => el.classList.add('sig-active'));
            }
        }
    }

    _buildMsgRow(hash, data, cols = this.columns.list) {
        const cells = cols.map(r => {
            const sig = data.repeaters.get(r);
            return sig ? this._buildSigCells(sig.rssi, sig.snr, hash, r) : '<td></td><td></td>';
        }).join('');
        const typeDisplay = this._useAbbreviatedTypes
            ? this._escHtml(this._abbreviateType(data.type))
            : this._escHtml(data.type || '?');
        const zsBadge = this._isZeroStuffed(data.rawHex)
            ? `<span class="zs-badge" title="Zero-stuffed frame: starts with ${this._zeroStuffedBytes(data.rawHex)} zero bytes — likely a receive artefact or a foreign transmitter, not real MeshCore traffic">⚠</span>`
            : '';
        return `<tr id="row-${hash}">
            <td class="msg-col-rx">
                <span class="rx-time">${this._formatTime(data.firstSeen)}</span>${zsBadge}<span class="rx-type" title="${this._escHtml(data.type || '?')}">${typeDisplay}</span>
            </td>
            ${cells}
        </tr>`;
    }

    _closeDetailRow(tr) {
        tr.classList.add('detail-closing');
        const cell = tr.querySelector('.detail-cell');
        if (cell) {
            const onEnd = () => tr.remove();
            cell.addEventListener('animationend', onEnd, { once: true });
            setTimeout(() => { cell.removeEventListener('animationend', onEnd); tr.remove(); }, 300);
        } else {
            tr.remove();
        }
    }

    toggleDetailRow(hash, col = null) {
        let existing = document.getElementById(`detail-${hash}`);
        // A row still playing its close animation has a removal timer pending
        // — reusing it made a freshly opened detail vanish a moment later.
        if (existing?.classList.contains('detail-closing')) { existing.remove(); existing = null; }
        this.msgTableBody?.querySelectorAll('.sig-active').forEach(el => el.classList.remove('sig-active'));
        // Same cell clicked again → close with animation
        if (existing && existing.dataset.col === (col ?? '')) { this._closeDetailRow(existing); return; }
        const row = document.getElementById(`row-${hash}`);
        if (!row) return;
        const detail = existing ?? document.createElement('tr');
        if (!existing) {
            detail.id = `detail-${hash}`;
            detail.className = 'detail-row';
            row.after(detail);
        }
        detail.dataset.col = col ?? '';
        detail.innerHTML = this._buildDetailRow(hash, col);
        if (col) {
            this.msgTableBody?.querySelectorAll(`[data-hash="${hash}"][data-col="${col}"]`)
                .forEach(el => el.classList.add('sig-active'));
        }
    }

    // Close every open packet-detail row at once (no close animation — this is
    // used before opening a different one). Also clears the sig-active cell mark.
    _closeAllDetails() {
        this._detailWanted = null;
        this.msgTableBody?.querySelectorAll('.sig-active').forEach(el => el.classList.remove('sig-active'));
        this.msgTableBody?.querySelectorAll('tr.detail-row').forEach(tr => tr.remove());
    }

    // Open the detail row for one packet (hash) under one repeater column, as if
    // the user had clicked that repeater's cell. Closes any other open details
    // first, and — since the table is paged — navigates to the page holding the
    // hash when it isn't on the current one. Called from the 2D-chart click.
    async _openPacketDetail(hash, col) {
        this._closeAllDetails();
        const wanted = this._detailWanted = {};
        if (this.model.ready) {
            // pageOfHash flushes first (a just-received packet may still sit in
            // the write buffer) and ensures a fresh narrow index for the current
            // selection. reset=false keeps that index (avoids a second scan) and
            // honours the explicit page.
            const page = await this.table.pageOfHash(hash);
            await this._loadTablePage(page, false);
        } else {
            this._renderMsgTable();
        }
        if (this._detailWanted !== wanted) return;   // closed again while the page was being read
        // The reload re-applied selection dimming; open the packet's detail on top.
        // Deliberately NO scrollIntoView: the packet table sits below the 3D map,
        // so scrolling the row into view yanked the page away from the chart the
        // user just clicked. The pinned tooltip is the click feedback.
        this.toggleDetailRow(hash, col);
    }

    _syntaxHighlightJson(json) {
        let out = '';
        let i = 0;
        const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        while (i < json.length) {
            if (json[i] === '"') {
                let j = i + 1;
                while (j < json.length) {
                    if (json[j] === '\\') { j += 2; continue; }
                    if (json[j] === '"') { j++; break; }
                    j++;
                }
                const str = json.slice(i, j);
                let k = j;
                while (k < json.length && json[k] === ' ') k++;
                const cls = json[k] === ':' ? 'jh-key' : 'jh-str';
                out += `<span class="${cls}">${esc(str)}</span>`;
                i = j;
            } else if (json[i] === '-' || (json[i] >= '0' && json[i] <= '9')) {
                let j = i + 1;
                while (j < json.length && /[\d.eE+\-]/.test(json[j])) j++;
                out += `<span class="jh-num">${json.slice(i, j)}</span>`;
                i = j;
            } else if (json.slice(i, i + 4) === 'true') {
                out += '<span class="jh-bool">true</span>'; i += 4;
            } else if (json.slice(i, i + 5) === 'false') {
                out += '<span class="jh-bool">false</span>'; i += 5;
            } else if (json.slice(i, i + 4) === 'null') {
                out += '<span class="jh-null">null</span>'; i += 4;
            } else {
                out += esc(json[i]); i++;
            }
        }
        return out;
    }

    _formatPacketDetail(packet) {
        const clean = JSON.parse(JSON.stringify(packet));
        delete clean.isValid;
        if (clean.payload) delete clean.payload.raw;


        const walk = (obj) => {
            if (!obj || typeof obj !== 'object') return;
            for (const [k, v] of Object.entries(obj)) {
                if ((k === 'timestamp' || k === 'time') && typeof v === 'number' && v > 1_000_000_000 && v < 4_000_000_000) {
                    obj[k] = new Date(v * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
                } else if (typeof v === 'object' && v !== null) {
                    walk(v);
                }
            }
        };
        walk(clean);
        return JSON.stringify(clean, null, 2);
    }

    _buildDetailRow(hash, col = null) {
        const data = this.table.rowData(hash);
        if (!data) return '';
        // Span every rendered column (the table shows the union of live + disk
        // columns, which can exceed the column model).
        const colCount = this._visibleCols?.length ?? this.columns.count;
        const colspan = 1 + colCount * 2;

        // Use per-repeater packet/rawHex when available (each repeater receives a different path)
        const repEntry = col ? data.repeaters.get(col) : null;
        let pkt = repEntry?.packet ?? data.packet;
        const hex = repEntry?.rawHex ?? data.rawHex;
        // Disk-paged rows carry packet:null (the decoded form isn't stored — see
        // packet-store.js) — reconstruct it from the raw bytes on demand and
        // cache it on the entry so re-renders of an open detail don't re-decode.
        // (Not for discover responses: their hex is a companion frame, not a
        // LoRa packet, and "decodes" into a bogus Direct/Ack.)
        if (!pkt && hex && !String(hash).startsWith('DSC:')) {
            try { pkt = MeshCoreDecoder.decode(hex); } catch (_) { pkt = null; }
            if (pkt) { if (repEntry) repEntry.packet = pkt; else data.packet = pkt; }
        }

        let header = '';
        if (repEntry) {
            const rc = this._signalColor(repEntry.rssi, -70, -130);
            const sc = this._signalColor(repEntry.snr,  13, -10, 0);
            const timeStr = repEntry.time ? this._formatTimeMs(repEntry.time) : '';
            const hexPart = hex
                ? ` &nbsp; <code class="raw-hex" data-hex="${hex}" title="Click to copy raw hex">${this._escHtml(hex.slice(0, 12))}…</code>`
                : '';
            const rs = repEntry.remoteSnr ?? data.meta?.remoteSnr;
            const uplinkPart = rs != null
                ? ` &nbsp; Uplink SNR <span style="color:${this._signalColor(rs, 13, -10, 0)};font-weight:700">${this._fmtSnr(rs)} dB</span>`
                : '';
            const colName = this.contacts.nameForCol(col);
            header = `<div class="detail-sig">` +
                `<span class="rl-dot" style="${this._repDotStyle(col)}"></span>` +
                `<b>${this._escHtml(this.displayId(col))}</b>` +
                (colName ? ` <span class="detail-col-name">${this._escHtml(colName)}</span>` : '') +
                (timeStr ? ` &nbsp; <span class="detail-time">${timeStr}</span>` : '') +
                ` &nbsp; RSSI <span style="color:${rc};font-weight:700">${repEntry.rssi ?? '—'}</span>` +
                ` &nbsp; SNR <span style="color:${sc};font-weight:700">${this._fmtSnr(repEntry.snr)}</span>` +
                uplinkPart +
                hexPart +
                `</div>`;
        }

        const typeHtml = data.type
            ? `<div class="detail-type">${this._escHtml(data.type)}</div>`
            : '';
        // Trace packets: the header path carries per-hop SNR (exposed by the
        // decoder as payload.decoded.snrValues) — show it above the JSON.
        let traceHtml = '';
        const snrVals = pkt?.payloadType === 9 ? pkt.payload?.decoded?.snrValues : null;
        if (Array.isArray(snrVals) && snrVals.length) {
            traceHtml = `<div class="detail-trace">📶 Per-hop SNR (header path): ${snrVals.map(s => `${s} dB`).join(' → ')}</div>`;
        }
        const zsN = this._zeroStuffedBytes(hex ?? data.rawHex);
        const zsHtml = zsN >= 8
            ? `<div class="detail-zs">⚠ Zero-stuffed frame: begins with ${zsN} zero bytes. Real MeshCore traffic never looks like this — most likely a receive artefact or a foreign transmitter on the same radio settings. The decoded fields below are meaningless.</div>`
            : '';
        const jsonHtml = pkt
            ? `<pre class="detail-json">${this._syntaxHighlightJson(this._formatPacketDetail(pkt))}</pre>`
            : '';
        let metaHtml = '';
        if (data.meta?.pubKeyFull) {
            const pk = data.meta.pubKeyFull.toUpperCase().match(/.{1,8}/g).join(' ');
            const contact = this.contacts.get(data.meta.pubKeyFull);
            const name = contact?.name ?? data.meta.name ?? null;
            const TYPE_NAMES = { 1: 'Chat', 2: 'Repeater', 3: 'Room server', 4: 'Sensor' };
            const typeName = contact?.type != null ? (TYPE_NAMES[contact.type] ?? `Type ${contact.type}`) : null;
            const typeStr = typeName ? ` <span style="color:#888">(${this._escHtml(typeName)})</span>` : '';
            metaHtml = `<div class="detail-pubkey">${typeStr ? typeStr + ' &nbsp; ' : ''}Key: <code>${pk}</code></div>`;
        }

        // A neighbor is recorded when the repeater tells us (see _handleNeighborLine).
        const ago = data.meta?.secsAgo ?? 0;
        if (ago >= 60) {
            const [n, unit] = ago < 5400 ? [ago / 60, 'min'] : ago < 172800 ? [ago / 3600, 'h'] : [ago / 86400, 'days'];
            metaHtml += `<div class="detail-pubkey">Heard by the repeater ${Math.round(n)} ${unit} earlier.</div>`;
        }

        // Decrypted channel message (e.g. Public channel), when a matching key is known
        let msgHtml = '';
        const decMsg = pkt?.payload?.decoded?.decrypted;
        if (decMsg?.message != null) {
            const who = decMsg.sender ? `<b>${this._escHtml(String(decMsg.sender))}</b>: ` : '';
            msgHtml = `<div class="detail-msg">💬 ${who}${this._escHtml(String(decMsg.message))}</div>`;
        }

        return `<td colspan="${colspan}" class="detail-cell" title="Click to hide detail"><div class="detail-content">${typeHtml}${zsHtml}${traceHtml}${header}${metaHtml}${msgHtml}${jsonHtml}</div></td>`;
    }

    _buildSigCells(rssi, snr, hash, col) {
        const rc = this._signalColor(rssi, -70, -130);
        const sc = this._signalColor(snr,  13, -10, 0);
        const rssiStr = rssi != null ? rssi : '—';
        const snrStr  = this._fmtSnr(snr);
        return `<td class="sig-snr"  data-hash="${hash}" data-col="${col}" style="color:${sc}">${snrStr}</td>` +
               `<td class="sig-rssi" data-hash="${hash}" data-col="${col}" style="color:${rc}">${rssiStr}</td>`;
    }

    _scheduleChartRender() {
        if (this._chartRenderPending) return;
        this._chartRenderPending = true;
        requestAnimationFrame(() => {
            this._chartRenderPending = false;
            this._renderCharts();
        });
    }

    // --- Chart ---


    // Per-column colour lives in ColumnModel (next to its seed); these two are
    // the presentation entry points. Light variant — used by the 3D map, whose
    // background is always light.
    getRepeaterColor(col) {
        return this.columns.color(col);
    }

    // Theme-aware colour for the 2D UI: dark theme lifts the lightness.
    _dotColor(col) {
        return this.columns.color(col, { dark: !document.documentElement.classList.contains('light-theme') });
    }

    // Stock-firmware repeater RX lines carry no packet hash: a flood summary
    // names the origin (not the node we heard) and direct traffic has no hop
    // identity at all. Such packets must never be merged with one another — each
    // is its own distinct observation — so we mint a globally-unique sentinel
    // hash for every one at capture time. That UUID is written to the CSV, so it
    // also keeps observations distinct across capture sessions and imports, while
    // re-importing the same file stays idempotent (identical hashes are deduped).
    _makeUnknownHash() {
        const rand = (typeof crypto !== 'undefined' && crypto.randomUUID)
            ? crypto.randomUUID()
            : (Date.now().toString(36) + '-' + Math.random().toString(36).slice(2));
        return 'unknown-' + rand;
    }

    // The two pseudo columns aren't real nodes, so they get a reserved look the
    // hash can never produce: a black-ringed circle, filled yellow (direct) or
    // white (unknown).
    _isPseudoCol(col) { return col === 'direct' || col === 'unknown'; }
    _pseudoRing(col)  { return col === 'direct' ? '#111' : '#c00'; }
    _pseudoFill(col)  { return col === 'direct' ? '#ffd400' : '#fff'; }

    // Inline style for a .rl-dot swatch.
    _repDotStyle(col) {
        if (this._isPseudoCol(col))
            return `background:${this._pseudoFill(col)};border:2px solid ${this._pseudoRing(col)};box-sizing:border-box`;
        return `background:${this._dotColor(col)}`;
    }

    // Same, applied to an existing element (JS-updated dots).
    _applyDotStyle(el, col) {
        if (!el) return;
        if (this._isPseudoCol(col)) {
            el.style.background = this._pseudoFill(col);
            el.style.border = `2px solid ${this._pseudoRing(col)}`;
            el.style.boxSizing = 'border-box';
        } else {
            el.style.background = this._dotColor(col);
            el.style.border = '';
        }
    }

    // SVG marker paint for chart dots.
    _markerFill(col)         { return this._isPseudoCol(col) ? this._pseudoFill(col) : this._dotColor(col); }
    _markerStroke(col, base) { return this._isPseudoCol(col) ? this._pseudoRing(col) : base; }
    _markerStrokeW(col, base){ return this._isPseudoCol(col) ? Math.max(base, 2) : base; }

    // Format an SNR for display: whole numbers (e.g. the repeater log, which
    // truncates SNR to integer dB) show without a decimal; finer values keep one.
    _fmtSnr(v) {
        if (v == null || !isFinite(v)) return '—';
        return Number.isInteger(v) ? String(v) : v.toFixed(1);
    }

    _renderCharts() {
        // (By what is known of the repeater, not by the points drawn: zoomed in, or
        // while its label is changing, there may be none for a moment.)
        if (this.selection.col
            && !((this.columns.stats(this.selection.col)?.lastSeen ?? -1) >= this.windows.displayCutoff())
            && !this._colHasMapMarker(this.selection.col)) {
            this._selectRepeater(null);
        }
        this._renderChart('snr');
        this._renderChart('rssi');
    }

    // Y range for the chart. Scaled to the points inside the CURRENT X window
    // [tMin,tMax] (defaults to everything) — not the whole cached layer — so the
    // scale doesn't jump when the data source flips between the coarse full-extent
    // base layer and the finer zoom layer (which cover different time spans) while
    // panning/zooming. Callers pass the window they render/hit-test with.
    _chartYBounds(type, tMin = -Infinity, tMax = Infinity) {
        const inWin = p => p.time >= tMin && p.time <= tMax;
        const pts = this._visibleChartPoints();
        // Avoid spread on potentially large arrays (Math.min(...arr) has an arg-count limit)
        let vMin = Infinity, vMax = -Infinity;
        // Only the series actually drawn: with Incoming unticked the SNR axis
        // must fit the outgoing stars, not the hidden incoming range.
        const showIn  = type !== 'snr' || this._snrShowIncoming !== false;
        const showOut = type === 'snr' && this._snrShowOutgoing !== false;
        for (const p of showIn ? pts : []) {
            if (!inWin(p)) continue;
            const v = type === 'rssi' ? p.rssi : p.snr;
            if (v == null) continue;
            if (v < vMin) vMin = v;
            if (v > vMax) vMax = v;
        }
        if (showOut) {
            for (const p of this._visibleSentSnrPts()) {
                if (!inWin(p)) continue;
                if (p.snr < vMin) vMin = p.snr;
                if (p.snr > vMax) vMax = p.snr;
            }
        }
        if (vMin === Infinity) { vMin = 0; vMax = 1; }
        const rawRange = vMax - vMin || 1;
        const yStep = rawRange <= 5 ? 1 : rawRange <= 10 ? 2 : rawRange <= 25 ? 5 : rawRange <= 50 ? 10 : 20;
        const yPad = Math.max(1, yStep / 2);
        const yMin = Math.floor((vMin - yPad) / yStep) * yStep;
        const yMax = Math.ceil((vMax + yPad) / yStep) * yStep;
        return { yMin, yMax, yStep };
    }

    _earliestTime(pts) {
        let m = Infinity;
        for (const p of pts) if (p.time < m) m = p.time;
        return m;
    }

    // A double-click resets the zoom. Its first click has picked a point: undo that.
    _onChartDblClick() {
        if (!this._chartZoom) return;
        this._closeAllDetails();
        this.hideChartTooltip(true);
        if (this.selection.col !== (this._selBeforeClick ?? null)) this._selectRepeater(this._selBeforeClick);
        this._clearChartZoom();
    }

    _onChartClick(e, type) {
        // A drag-to-zoom gesture ends with a click event we must not treat as a tap.
        const again = e.detail > 1;   // the second of a double-click
        if (!again) this._selBeforeClick = this.selection.col;
        if (this._suppressChartClick) { this._suppressChartClick = false; return; }
        if (again) return;
        const incomingPts = (type === 'snr' && !this._snrShowIncoming) ? [] : this._visibleChartPoints();
        const sentPts = type === 'snr' ? (this._snrShowOutgoing ? this._visibleSentSnrPts() : []) : [];
        const pts = type === 'snr' ? [...incomingPts, ...sentPts] : incomingPts;
        if (!pts.length) return;
        const svg = type === 'rssi' ? this.rssiChartSvg : this.snrChartSvg;
        if (!svg) return;
        const rect = svg.getBoundingClientRect();
        // The page may be CSS-scaled (desktop/text-size transforms <body>), so
        // getBoundingClientRect() is in scaled px while the chart drew itself
        // in layout px (svg.clientWidth). Divide the cursor by the scale, then
        // hit-test in the exact geometry the chart was last drawn with.
        const scale = (rect.width && svg.clientWidth) ? rect.width / svg.clientWidth : 1;
        const mx = (e.clientX - rect.left) / scale;
        const my = (e.clientY - rect.top) / scale;
        const { xOf, yOf, tMin: wMin, tMax: wMax } = this._lastDrawGeometry(svg, type);
        let nearest = null, minDist = Infinity;
        for (const p of pts) {
            const v = type === 'rssi' ? p.rssi : p.snr;
            if (v == null) continue;
            if (p.time < wMin || p.time > wMax) continue;   // clipped away — not drawn
            const dx = xOf(p.time) - mx;
            const dy = yOf(v) - my;
            const d = dx * dx + dy * dy;
            if (d < minDist) { minDist = d; nearest = p; }
        }
        if (!nearest || minDist > 2500) {
            if (this.selection.col) this._selectRepeater(null);
            this.hideChartTooltip(true);
            return;
        }
        // Clicking a point selects its repeater (narrowing the packet table) and
        // opens that packet's detail row in Received Packets. Clicking the point
        // whose detail is already open toggles the whole thing back off. Cluster
        // points carry no single hash, so they only select/deselect + close.
        const detailOpen = nearest.hash && document.getElementById(`detail-${nearest.hash}`);
        const sameOpen = detailOpen && detailOpen.dataset.col === (nearest.col ?? '');
        if (this.selection.col === nearest.col && (sameOpen || !nearest.hash)) {
            this._closeAllDetails();
            this._selectRepeater(null);
            this.hideChartTooltip(true);
            return;
        }
        // Switching repeaters: skip _selectRepeater's own table reload when we are
        // about to open a specific packet, so the two don't race on the page.
        if (this.selection.col !== nearest.col)
            this._selectRepeater(nearest.col, !!nearest.hash);
        this.showChartTooltip(e, type, true);
        if (nearest.hash) this._openPacketDetail(nearest.hash, nearest.col);
        else this._closeAllDetails();
    }

    // ----- 2D-chart X-axis zoom ------------------------------------------
    // Both charts share one zoom window (this._chartZoom) so the SNR and RSSI
    // time axes stay aligned. Gestures: mouse wheel (zoom about the cursor),
    // drag a region with the mouse, two-finger pinch on touch. Double-click or
    // the "Reset zoom" button returns to the full auto/live window.

    // A viewport clientX mapped into the SVG's own (local, pre-transform) pixel
    // space — the space style.left and the SVG's internal drawing both use.
    // The page may be CSS-scaled (the desktop / text-size zoom transforms
    // <body>), so getBoundingClientRect() is in scaled viewport pixels while
    // svg.clientWidth is the unscaled layout width; dividing by their ratio
    // undoes the scale. (Without this the drag-zoom selection band, positioned
    // via style.left, landed off to the side by the scale factor.)
    _chartLocalX(svg, clientX) {
        const rect = svg.getBoundingClientRect();
        const scale = (rect.width && svg.clientWidth) ? rect.width / svg.clientWidth : 1;
        return (clientX - rect.left) / scale;
    }

    // Map a clientX over `svg` to a time, using the window the chart was last
    // drawn with (so it matches what's on screen).
    // The horizontal data frame the points are drawn in (see _chartGeometry):
    // the plot starts at pl + padX and is innerW wide, in SVG-local px; `scale`
    // converts client (CSS) px to local px when the page is text-size scaled.
    _chartXFrame(svg) {
        const { l: pl, r: pr } = CHART_PAD;
        const cw = Math.max(1, svg.clientWidth - pl - pr);
        const padX = this._dotSize * 3.5 + 2;
        const rect = svg.getBoundingClientRect();
        const scale = (rect.width && svg.clientWidth) ? rect.width / svg.clientWidth : 1;
        return { x0: pl + padX, innerW: Math.max(1, cw - 2 * padX), scale };
    }

    _chartTimeAtClientX(svg, clientX) {
        const win = this._lastChartWindow ?? this._chartFullWindow;
        if (!win) return null;
        // Exact inverse of the drawing transform (incl. the dot inset), so the
        // drag band, wheel and pinch anchors sit under the pointer.
        const { x0, innerW } = this._chartXFrame(svg);
        const frac = Math.max(0, Math.min(1, (this._chartLocalX(svg, clientX) - x0) / innerW));
        return win.tMin + frac * (win.tMax - win.tMin);
    }

    _setChartZoom(tMin, tMax) {
        const full = this._chartFullWindow;
        if (!full || !(tMax > tMin)) return;
        // Clamp to the available data extent.
        tMin = Math.max(full.tMin, tMin);
        tMax = Math.min(full.tMax, tMax);
        const MIN_SPAN = 1000;   // don't zoom tighter than 1 s
        if (tMax - tMin < MIN_SPAN) {
            const mid = (tMin + tMax) / 2;
            tMin = Math.max(full.tMin, mid - MIN_SPAN / 2);
            tMax = Math.min(full.tMax, mid + MIN_SPAN / 2);
        }
        // Covers (almost) the whole range ⇒ drop the zoom and resume auto/live —
        // a ≥99%-of-full window isn't a meaningful zoom, so don't keep zoom state
        // (and the Reset button) around for it.
        if (tMax - tMin >= (full.tMax - full.tMin) * 0.99) { this._clearChartZoom(); return; }
        this._chartZoom = { tMin, tMax };
        // If the window reaches the live/right edge, arm live-follow so it tracks
        // now while measuring (see _advanceLiveZoom). tMax was clamped to full.tMax.
        this._chartFollowLive = tMax >= full.tMax - 1;
        this._updateZoomResetBtns();
        this._scheduleChartRender();        // instant: rescale the current cache
        this._scheduleChartCacheRefresh();  // then refine resolution for the new window
    }

    _clearChartZoom() {
        const had = !!this._chartZoom;
        this._chartZoom = null;
        this._chartFollowLive = false;
        this._updateZoomResetBtns();
        if (had) { this._scheduleChartRender(); this._scheduleChartCacheRefresh(); }
    }

    // Swallow the click that may trail a drag/pan gesture, but auto-expire so a
    // later genuine tap is never lost (touch pan preventDefaults, so the click
    // sometimes never arrives to consume the flag).
    _suppressClickBriefly() {
        this._suppressChartClick = true;
        clearTimeout(this._suppressClickTimer);
        this._suppressClickTimer = setTimeout(() => { this._suppressChartClick = false; }, 400);
    }

    // Slide the zoom window along the X axis by dtMs (keeping its span), clamped
    // to the data extent. No-op unless currently zoomed.
    _panChartZoom(dtMs) {
        if (!this._chartZoom || !this._chartFullWindow || !dtMs) return;
        const full = this._chartFullWindow;
        const span = this._chartZoom.tMax - this._chartZoom.tMin;
        let nMin = this._chartZoom.tMin + dtMs;
        let nMax = this._chartZoom.tMax + dtMs;
        if (nMin < full.tMin) { nMin = full.tMin; nMax = nMin + span; }
        if (nMax > full.tMax) { nMax = full.tMax; nMin = nMax - span; }
        this._chartZoom = { tMin: nMin, tMax: nMax };
        // Panning onto the right edge (re)arms live-follow; panning away disarms it.
        this._chartFollowLive = nMax >= full.tMax - 1;
        // While measuring, snap to the live edge boundaries immediately (don't wait
        // for the next tick): a left pan can't drag the window older than the prune
        // cutoff — into removed / never-shown space — and a right pan re-pins live.
        // Same rules as _advanceLiveZoom, so a drag just "sticks" at the boundary.
        if (!this.windows.frozenAt) {
            const corrected = ChartZoom.advanceZoomWindow(
                this._chartZoom, Date.now(),
                { displayLifetime: this.windows.displayMs, hashLifetime: this.windows.retentionMs },
                this._chartFollowLive);
            if (corrected) this._chartZoom = corrected;
        }
        this._updateZoomResetBtns();
        this._scheduleChartRender();
        this._scheduleChartCacheRefresh();
    }

    // While measuring (chart live, not frozen) keep an active zoom window tracking
    // the data as time advances, in the two edge cases the user expects:
    //   (1) the window is pinned to the live/right edge (_chartFollowLive) → keep
    //       its right edge at now, so it shows the newest records instead of
    //       standing still while new data streams in off-screen;
    //   (2) pruning / a finite Display window is trimming old points and the
    //       window's left edge has reached the prune cutoff → ride the cutoff
    //       forward so the window keeps showing live data instead of sitting over
    //       already-removed (empty) space.
    // The span is preserved. Manually panning away from the right edge clears the
    // follow flag (_panChartZoom); panning back re-arms it. Driven by the 2 s tick.
    _advanceLiveZoom() {
        if (!this._chartZoom || this.windows.frozenAt) return;
        const next = ChartZoom.advanceZoomWindow(
            this._chartZoom, Date.now(),
            { displayLifetime: this.windows.displayMs, hashLifetime: this.windows.retentionMs },
            this._chartFollowLive);
        if (!next) return;
        this._chartZoom = next;
        this._scheduleChartRender();
        if (this.charts.zoomLeft) this._scheduleChartCacheRefresh();
    }

    // React to a zoom change, debounced so a wheel/pinch gesture coalesces into
    // one action once it settles. Zooming IN (or moving the zoom window) builds
    // a finer disk layer for it; zooming OUT just drops the layer and re-derives
    // from the always-current base — no disk read.
    _scheduleChartCacheRefresh() {
        clearTimeout(this._chartCacheTimer);
        this._chartCacheTimer = setTimeout(() => {
            if (this._chartZoom) {
                this.charts.rebuildZoomLayer();
            } else {
                this.charts.dropZoomLayer();
                this.charts.derive();
            }
        }, 140);
    }

    _updateZoomResetBtns() {
        const zoomed = !!this._chartZoom;
        for (const b of (this._zoomResetBtns ?? [])) b.classList.toggle('hidden', !zoomed);
    }

    _showZoomSel(svg, xa, xb) {
        const wrap = svg.parentElement;
        if (!wrap) return;
        let band = this._zoomSelBand;
        if (!band || band.parentElement !== wrap) {
            band = document.createElement('div');
            band.className = 'chart-zoom-sel';
            wrap.appendChild(band);
            this._zoomSelBand = band;
        }
        const { l: pl, r: pr } = CHART_PAD;
        // Position in the SVG's local px (what style.left uses) — see _chartLocalX:
        // a CSS-scaled page would otherwise offset the band by the scale factor.
        const xaL = this._chartLocalX(svg, xa);
        const xbL = this._chartLocalX(svg, xb);
        const left  = Math.max(pl, Math.min(xaL, xbL));
        const right = Math.min(svg.clientWidth - pr, Math.max(xaL, xbL));
        band.style.left = left + 'px';
        band.style.width = Math.max(0, right - left) + 'px';
        band.style.display = 'block';
    }

    _hideZoomSel() {
        if (this._zoomSelBand) this._zoomSelBand.style.display = 'none';
    }

    _bindChartZoom(svg, type) {
        // Lazily add a per-chart "Reset zoom" button (shown only while zoomed).
        const wrap = svg.parentElement;
        if (wrap && !wrap.querySelector('.chart-zoom-reset')) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'chart-zoom-reset hidden';
            btn.textContent = '⤢ Reset zoom';
            btn.title = 'Reset X-axis zoom (or double-click the chart)';
            btn.addEventListener('click', ev => { ev.stopPropagation(); this._clearChartZoom(); });
            wrap.appendChild(btn);
            (this._zoomResetBtns ??= []).push(btn);
        }

        // Wheel: zoom about the cursor (wheel up = zoom in). While zoomed,
        // Shift+wheel or a horizontal wheel/trackpad gesture pans along X.
        svg.addEventListener('wheel', e => {
            const win = this._lastChartWindow ?? this._chartFullWindow;
            if (!win) return;
            const span = win.tMax - win.tMin;
            if (this._chartZoom && (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY))) {
                e.preventDefault();
                const d = e.shiftKey ? e.deltaY : e.deltaX;
                this._panChartZoom(Math.sign(d) * span * 0.2);
                return;
            }
            const tAt = this._chartTimeAtClientX(svg, e.clientX);
            if (tAt == null) return;
            // At full view a zoom-OUT (wheel down) just clamps back to full — a
            // no-op. Don't swallow it, so the page scrolls instead of the wheel
            // getting trapped over the full-width chart. Zoom-IN (wheel up) still
            // works from full view; once zoomed, both directions are handled.
            if (!this._chartZoom && e.deltaY > 0) return;
            e.preventDefault();
            const factor = e.deltaY < 0 ? 1 / 1.2 : 1.2;
            this._setChartZoom(tAt - (tAt - win.tMin) * factor, tAt + (win.tMax - tAt) * factor);
        }, { passive: false });

        // Mouse drag → select an X region to zoom into. Distinguish from a click
        // by a small movement threshold; a real drag suppresses the click.
        let drag = null;
        svg.addEventListener('mousedown', e => {
            if (e.button !== 0) return;
            e.preventDefault();   // don't start a text/SVG selection while dragging
            drag = { startX: e.clientX, moved: false };
        });
        window.addEventListener('mousemove', e => {
            if (!drag) return;
            if (!drag.moved && Math.abs(e.clientX - drag.startX) > 4) drag.moved = true;
            if (drag.moved) { this._showZoomSel(svg, drag.startX, e.clientX); this.hideChartTooltip(); }
        });
        window.addEventListener('mouseup', e => {
            if (!drag) return;
            const d = drag; drag = null;
            this._hideZoomSel();
            if (!d.moved) return;                 // it was a click → leave to _onChartClick
            this._suppressClickBriefly();
            const t1 = this._chartTimeAtClientX(svg, d.startX);
            const t2 = this._chartTimeAtClientX(svg, e.clientX);
            if (t1 != null && t2 != null) this._setChartZoom(Math.min(t1, t2), Math.max(t1, t2));
        });

        // Two-finger pinch on touch. Each finger stays pinned to the time it
        // grabbed; we solve for the window that keeps both anchors under them.
        let pinch = null, pan = null;
        svg.addEventListener('touchstart', e => {
            if (e.touches.length !== 2) return;
            pan = null;   // a second finger landed → switch from pan to pinch
            const t0 = this._chartTimeAtClientX(svg, e.touches[0].clientX);
            const t1 = this._chartTimeAtClientX(svg, e.touches[1].clientX);
            if (t0 == null || t1 == null) return;
            pinch = { t0, t1 };
            this.hideChartTooltip();
            e.preventDefault();
        }, { passive: false });
        svg.addEventListener('touchmove', e => {
            if (!pinch || e.touches.length !== 2) return;
            e.preventDefault();
            const { x0: fx, innerW: cw } = this._chartXFrame(svg);
            const x0 = this._chartLocalX(svg, e.touches[0].clientX) - fx;
            const x1 = this._chartLocalX(svg, e.touches[1].clientX) - fx;
            if (Math.abs(x0 - x1) < 1) return;
            const span = (pinch.t0 - pinch.t1) * cw / (x0 - x1);
            if (!isFinite(span) || span <= 0) return;
            const tMin = pinch.t0 - (x0 / cw) * span;
            this._setChartZoom(tMin, tMin + span);
        }, { passive: false });
        const endPinch = e => { if (e.touches.length < 2) pinch = null; };
        svg.addEventListener('touchend', endPinch);
        svg.addEventListener('touchcancel', endPinch);

        // One-finger drag pans along X while zoomed. A predominantly horizontal
        // move pans (we own it — touch-action:pan-y leaves horizontal to us); a
        // vertical move falls through to normal page scrolling. A tap still
        // selects a point (no movement ⇒ no pan, click proceeds).
        svg.addEventListener('touchstart', e => {
            pan = (e.touches.length === 1 && this._chartZoom)
                ? { x: e.touches[0].clientX, y: e.touches[0].clientY, mode: null, moved: false }
                : null;
        }, { passive: true });
        svg.addEventListener('touchmove', e => {
            if (!pan || e.touches.length !== 1) return;
            const t = e.touches[0];
            const dx = t.clientX - pan.x, dy = t.clientY - pan.y;
            if (pan.mode === null) {
                if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;   // wait for a clear direction
                pan.mode = Math.abs(dx) > Math.abs(dy) ? 'pan' : 'scroll';
            }
            if (pan.mode !== 'pan') return;        // vertical ⇒ let the page scroll
            e.preventDefault();
            const { innerW, scale } = this._chartXFrame(svg);
            const span = this._chartZoom.tMax - this._chartZoom.tMin;
            this._panChartZoom(-(dx / scale) / innerW * span);   // drag right → reveal earlier times
            pan.x = t.clientX; pan.y = t.clientY;  // incremental delta
            pan.moved = true;
            this.hideChartTooltip();
        }, { passive: false });
        const endPan = () => { if (pan && pan.moved) this._suppressClickBriefly(); pan = null; };
        svg.addEventListener('touchend', endPan);
        svg.addEventListener('touchcancel', endPan);

        // Double-click anywhere on the chart resets the zoom.
        svg.addEventListener('dblclick', e => { e.preventDefault(); this._onChartDblClick(); });
    }

    _xLabelStepMs(rangeMs, chartWidthPx) {
        // ~50 px per label for readability
        const targetSteps = Math.max(2, Math.floor(chartWidthPx / 50));
        const targetStep = rangeMs / targetSteps;
        const D = 24 * 3600000;
        const steps = [
            1000, 2000, 5000, 10000, 15000, 30000, 60000, 2*60000, 5*60000, 10*60000, 15*60000, 30*60000,
            3600000, 2*3600000, 3*3600000, 6*3600000, 12*3600000, D,
            2*D, 7*D, 14*D, 30*D,
        ];
        for (const s of steps) if (s >= targetStep) return s;
        return steps[steps.length - 1];
    }

    // Tick times in [tMin, tMax] every `step`, aligned to LOCAL time — a 6 h
    // step falls on 00/06/12/18 h and a day step on local midnight, as on a
    // clock. (Aligning to multiples of the step from the epoch is UTC: odd
    // hours in Central Europe, :30 in India.) Day-or-longer steps walk the
    // calendar, so a DST change doesn't shift them off midnight.
    _chartTicks(tMin, tMax, step) {
        const out = [];
        if (!(step > 0) || !(tMax >= tMin)) return out;
        const D = 24 * 3600000;
        if (step >= D) {
            const days = Math.round(step / D);
            const d = new Date(tMin); d.setHours(0, 0, 0, 0);
            if (d.getTime() < tMin) d.setDate(d.getDate() + 1);
            // Multi-day steps: anchor on a fixed local calendar grid (day number
            // since the epoch), so the ticks don't jump while panning.
            if (days > 1) {
                const dayNo = Math.round((d.getTime() - d.getTimezoneOffset() * 60000) / D);
                d.setDate(d.getDate() + ((days - dayNo % days) % days));
            }
            for (let i = 0; d.getTime() <= tMax && i < 1000; i++) {
                out.push(d.getTime());
                // Re-snap to midnight every step: where DST starts AT midnight
                // (Chile, Cuba …) that day's midnight is 01:00, and carrying
                // it forward put every later tick an hour off.
                d.setDate(d.getDate() + days); d.setHours(0, 0, 0, 0);
            }
            return out;
        }
        const off = t => -new Date(t).getTimezoneOffset() * 60000;
        let t = Math.ceil((tMin + off(tMin)) / step) * step - off(tMin);
        for (let i = 0; t <= tMax && i < 2000; i++, t += step) {
            // Across a DST change re-align to the new offset.
            const local = t + off(t);
            const aligned = Math.round(local / step) * step - off(t);
            if (aligned >= tMin && aligned <= tMax && out[out.length - 1] !== aligned) out.push(aligned);
        }
        return out;
    }

    // ----- shared chart plot geometry -------------------------------------
    // ONE source of truth for the plot rectangle, the horizontal data inset
    // and the time→x / value→y transforms. _renderChart draws with it and the
    // hit-testers (_onChartClick, showChartTooltip) measure with it. Each used
    // to carry its own copy of this block, which had to match byte for byte —
    // one drifting inset and clicks landed beside the dots.
    _chartGeometry(svg, tMin, tMax, yMin, yMax) {
        const W = svg.clientWidth || 600;
        const H = svg.clientHeight || 180;
        const { l: pl, r: pr, t: pt, b: pb } = CHART_PAD;
        const cw = W - pl - pr;
        const ch = H - pt - pb;
        const tRange = Math.max(1, tMax - tMin);
        const yRange = Math.max(1e-9, yMax - yMin);
        // Inset the data area horizontally so points at the very start/end of
        // the window aren't drawn half-off the edge (and stay clickable).
        const padX = this._dotSize * 3.5 + 2;          // ≈ dot radius + margin
        const innerW = Math.max(1, cw - 2 * padX);
        const xOf = t => pl + padX + (t - tMin) / tRange * innerW;
        const yOf = v => pt + (1 - (v - yMin) / yRange) * ch;
        return { W, H, pl, pr, pt, pb, cw, ch, tMin, tMax, tRange, yMin, yMax, yRange, padX, innerW, xOf, yOf };
    }

    // Geometry matching what the chart was LAST DRAWN with (window + Y
    // bounds) — what clicks and hovers must be hit-tested against.
    _lastDrawGeometry(svg, type) {
        const now = this.windows.frozenAt ?? Date.now();
        const win = this._lastChartWindow ?? { tMin: now - 5 * 60000, tMax: now };
        const { yMin, yMax } = this._lastChartY?.[type] ?? this._chartYBounds(type, win.tMin, win.tMax);
        return this._chartGeometry(svg, win.tMin, win.tMax, yMin, yMax);
    }

    _renderChart(type) {
        const wrap   = type === 'rssi' ? this.rssiChartWrap   : this.snrChartWrap;
        const svg    = type === 'rssi' ? this.rssiChartSvg    : this.snrChartSvg;
        if (!svg) return;
        wrap?.classList.remove('hidden');

        const allInPts  = this._visibleChartPoints();
        const allOutPts = type === 'snr' ? this._visibleSentSnrPts() : [];
        const pts       = (type === 'snr' && !this._snrShowIncoming) ? [] : allInPts;
        const sentPts   = type === 'snr' ? (this._snrShowOutgoing ? allOutPts : []) : [];
        const hasData    = pts.length > 0 || sentPts.length > 0;
        const hasAnyData = allInPts.length > 0 || allOutPts.length > 0;
        const noneSelected = type === 'snr' && !this._snrShowIncoming && !this._snrShowOutgoing;

        const now = this.windows.frozenAt ?? Date.now();
        const defaultWindow = 5 * 60000;
        let autoTMin;
        // The Display window defines the X axis; Auto-remove only caps it when
        // Display is "All" (nothing older exists then).
        if (isFinite(this.windows.displayMs)) autoTMin = now - this.windows.displayMs;
        else if (!hasAnyData) autoTMin = now - defaultWindow;
        else if (isFinite(this.windows.retentionMs)) autoTMin = this.windows.displayCutoff();
        else {
            autoTMin = allInPts.length ? this._earliestTime(allInPts) : Infinity;
            if (allOutPts.length) autoTMin = Math.min(autoTMin, this._earliestTime(allOutPts));
            if (!isFinite(autoTMin)) autoTMin = now - defaultWindow;
        }
        // X-axis zoom: both charts share one window so they stay aligned. The full
        // (un-zoomed) window is [autoTMin, now]; an active zoom narrows it, clamped
        // to the data extent. While zoomed the data fed in is only the zoom window,
        // so it can't reveal the true extent — keep the previously measured full
        // tMin and only let the right edge track live time, so zoom-out still works.
        if (this._chartZoom && this._chartFullWindow) {
            this._chartFullWindow = { tMin: this._chartFullWindow.tMin, tMax: now };
        } else {
            this._chartFullWindow = { tMin: autoTMin, tMax: now };
        }
        const full = this._chartFullWindow;
        let tMin = full.tMin, tMax = full.tMax;
        if (this._chartZoom) {
            let z = this._chartZoom;
            // Smooth live-follow / prune-ride: recompute the window against the
            // current `now` every frame so the edge glides, instead of moving only
            // on the 2 s tick (_advanceLiveZoom keeps _chartZoom itself in sync for
            // the disk cache — this is the display window, derived the same way).
            if (!this.windows.frozenAt) {
                const disp = ChartZoom.advanceZoomWindow(
                    z, now, { displayLifetime: this.windows.displayMs, hashLifetime: this.windows.retentionMs },
                    this._chartFollowLive);
                if (disp) z = disp;
            }
            tMin = Math.max(full.tMin, z.tMin);
            tMax = Math.min(full.tMax, z.tMax);
            if (tMax - tMin < 1) { tMin = full.tMin; tMax = full.tMax; }
        }
        this._lastChartWindow = { tMin, tMax };

        let yMin, yMax, yStep;
        if (!hasAnyData) {
            if (type === 'rssi') { yMin = -130; yMax = -30; yStep = 20; }
            else                 { yMin = -20;  yMax = 15;  yStep = 5;  }
        } else {
            ({ yMin, yMax, yStep } = this._chartYBounds(type, tMin, tMax));
        }
        let g = this._chartGeometry(svg, tMin, tMax, yMin, yMax);
        // Adapt yStep so major gridlines are ~35 px apart (more when taller, fewer when short)
        const maxMajorLines = Math.max(2, Math.floor(g.ch / 35));
        const niceYSteps = [0.5, 1, 2, 5, 10, 20, 50, 100];
        const minYStep = (yMax - yMin) / maxMajorLines;
        const adaptedStep = niceYSteps.find(s => s >= minYStep);
        if (adaptedStep && adaptedStep > yStep) {
            yStep = adaptedStep;
            // Re-snap the range to the wider step, or the gridlines land on odd
            // values (−2, 3, 8 …) and the top one goes missing.
            yMin = Math.floor(yMin / yStep) * yStep;
            yMax = Math.ceil(yMax / yStep) * yStep;
            g = this._chartGeometry(svg, tMin, tMax, yMin, yMax);
        }
        // Clicks and hovers are hit-tested against exactly this geometry.
        (this._lastChartY ??= {})[type] = { yMin, yMax };
        const { W, H, pl, pr, pt, pb, cw, ch, tRange, yRange } = g;

        // The SVG builders want fixed-precision strings; hit-testing uses the
        // same numeric transforms via _lastDrawGeometry — one math, two skins.
        const xOf = t => g.xOf(t).toFixed(1);
        const yOf = v => g.yOf(v).toFixed(1);
        const valOf = p => type === 'rssi' ? p.rssi : p.snr;

        const isDark = !document.documentElement.classList.contains('light-theme');
        const gridMinor = isDark ? 'rgba(255,255,255,0.05)' : '#ebebeb';
        const gridMajor = isDark ? 'rgba(255,255,255,0.10)' : '#ddd';
        const gridAxis  = isDark ? 'rgba(255,255,255,0.18)' : '#bbb';
        const labelFill = isDark ? '#8892b8' : '#888';
        const dotStroke = isDark ? 'rgba(0,0,0,0.55)' : 'rgba(0,0,0,0.28)';

        const parts = [];

        // Bundle the geometry/scale/theme context so the grid and data-series
        // builders take one parameter instead of ~20. The transforms (xOf/yOf)
        // and valOf are captured as-is.
        const geom = {
            W, H, pl, pr, pt, pb, cw, ch, tMin, tMax, tRange, yMin, yMax, yStep, yRange,
            xOf, yOf, valOf, isDark, gridMinor, gridMajor, gridAxis, labelFill, dotStroke,
        };
        this._pushChartGrid(parts, geom, type);
        this._pushChartSeries(parts, geom, type, pts, sentPts, hasData);

        if (!hasData) {
            const msg = noneSelected ? 'Select Incoming or Outgoing above' : 'Waiting for data…';
            parts.push(`<text x="${(pl + cw / 2).toFixed(1)}" y="${(pt + ch / 2).toFixed(1)}" text-anchor="middle" font-size="11" fill="${labelFill}">${msg}</text>`);
        }

        svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
        svg.innerHTML = parts.join('');
    }

    // Append the static chart frame (Y/X gridlines + labels + axes) to `parts`.
    _pushChartGrid(parts, geom, type) {
        const { pl, cw, pt, ch, tMin, tMax, tRange, yMin, yMax, yStep, xOf, yOf,
                gridMinor, gridMajor, gridAxis, labelFill } = geom;
        // Y grid + labels (major every yStep, minor every yStep/2)
        const yMinorStep = yStep / 2;
        for (let y = yMin + yMinorStep; y < yMax; y += yStep) {
            const yp = yOf(y);
            parts.push(`<line x1="${pl}" y1="${yp}" x2="${pl + cw}" y2="${yp}" stroke="${gridMinor}" stroke-width="1"/>`);
        }
        for (let y = yMin; y <= yMax; y += yStep) {
            const yp = yOf(y);
            parts.push(`<line x1="${pl}" y1="${yp}" x2="${pl + cw}" y2="${yp}" stroke="${gridMajor}" stroke-width="1"/>`);
            parts.push(`<text x="${pl - 3}" y="${(+yp + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="${labelFill}">${y}</text>`);
        }

        // Y axis label
        const yLabel = type === 'rssi' ? 'dBm' : 'dB';
        const yLabelCy = (pt + ch / 2).toFixed(1);
        parts.push(`<text x="10" y="${yLabelCy}" text-anchor="middle" font-size="9" fill="${labelFill}" transform="rotate(-90,10,${yLabelCy})">${yLabel}</text>`);

        // X grid + labels — adaptive step based on chart width and visible range
        const labelStep = this._xLabelStepMs(tRange, cw);
        // Minor lines halve the step — except where half isn't whole days
        // (a 7-day step), which would be rounded to an uneven grid: use days.
        const D = 24 * 3600000;
        const minorStep = labelStep > D && (labelStep / 2) % D !== 0 ? D : labelStep / 2;
        // Use date+time when the visible range spans more than ~12 h
        const useDate = tRange > 12 * 3600000;
        const fmtOpts = labelStep >= 24 * 3600000
            ? { month: '2-digit', day: '2-digit' }            // day ticks sit on midnight: the time adds nothing
            : useDate
            ? { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }
            : (labelStep < 60000
                ? { hour: '2-digit', minute: '2-digit', second: '2-digit' }
                : { hour: '2-digit', minute: '2-digit' });
        const majors = this._chartTicks(tMin, tMax, labelStep);
        const majorSet = new Set(majors);
        for (const t of this._chartTicks(tMin, tMax, minorStep)) {
            if (majorSet.has(t)) continue;
            const xp = xOf(t);
            parts.push(`<line x1="${xp}" y1="${pt}" x2="${xp}" y2="${pt + ch}" stroke="${gridMinor}" stroke-width="1"/>`);
        }
        for (const t of majors) {
            const xp = xOf(t);
            parts.push(`<line x1="${xp}" y1="${pt}" x2="${xp}" y2="${pt + ch}" stroke="${gridMajor}" stroke-width="1"/>`);
            const lbl = new Date(t).toLocaleString('en-GB', fmtOpts).replace(',', '');
            parts.push(`<text x="${xp}" y="${pt + ch + 14}" text-anchor="middle" font-size="9" fill="${labelFill}">${lbl}</text>`);
        }

        // Axes
        parts.push(`<line x1="${pl}" y1="${pt}" x2="${pl}" y2="${pt + ch}" stroke="${gridAxis}" stroke-width="1"/>`);
        parts.push(`<line x1="${pl}" y1="${pt + ch}" x2="${pl + cw}" y2="${pt + ch}" stroke="${gridAxis}" stroke-width="1"/>`);
    }

    // Append the clipped data layer (noise floor, per-repeater lines, dots and
    // outgoing-SNR stars) to `parts`.
    _pushChartSeries(parts, geom, type, pts, sentPts, hasData) {
        const { pl, pt, cw, ch, tMin, tMax, xOf, yOf, valOf, dotStroke } = geom;
        // Clip the data layer (noise floor, lines, dots, stars) to the plot rect so
        // that when zoomed in, points outside the X window don't spill over the
        // axes/labels. Grid, axes and labels stay outside the clip.
        const clipId = `chartClip-${type}`;
        parts.push(`<defs><clipPath id="${clipId}"><rect x="${pl}" y="${pt}" width="${cw}" height="${ch}"/></clipPath></defs>`);
        parts.push(`<g clip-path="url(#${clipId})">`);

        // Noise floor area (RSSI chart only) — drawn behind repeater lines/dots
        if (type === 'rssi' && hasData) {
            const sorted = [...pts].filter(p => p.rssi != null && p.snr != null).sort((a, b) => a.time - b.time);
            if (sorted.length > 0) {
                const bottom = (pt + ch).toFixed(1);
                const lastP = sorted[sorted.length - 1];
                const nfPts = sorted.map(p => `${xOf(p.time)},${yOf(p.rssi - p.snr)}`);
                nfPts.push(`${xOf(tMax)},${yOf(lastP.rssi - lastP.snr)}`);
                const topEdge = nfPts.join(' ');
                const firstX = xOf(sorted[0].time);
                const lastX  = xOf(tMax);
                parts.push(
                    `<polygon points="${topEdge} ${lastX},${bottom} ${firstX},${bottom}" ` +
                    `fill="rgba(140,140,140,0.15)"/>`,
                    `<polyline points="${topEdge}" fill="none" stroke="rgba(120,120,120,0.45)" stroke-width="1"/>`
                );
            }
        }

        // Device-measured noise floor (GET_STATS RADIO, 10 s poll) — a dashed
        // line over the shaded estimate above. Unlike the estimate it also
        // exists between packets; the two deliberately coexist (the estimate
        // covers imports/old data and browsers without the stats poll). The
        // polyline breaks where sampling gapped (disconnect, Doze).
        if (type === 'rssi' && this._noiseSamples.length) {
            const win = this._noiseSamples.filter(s => s.t >= tMin && s.t <= tMax);
            // Decimate to ~2 samples per pixel column so an "All" view over
            // days doesn't emit tens of thousands of points.
            const maxPts = Math.max(4, cw * 2);
            const step = Math.ceil(win.length / maxPts);
            const runs = [];
            let run = [];
            let prevT = null;
            for (let i = 0; i < win.length; i += step) {
                const s = win[i];
                if (prevT != null && s.t - prevT > Math.max(30000, step * 10000 * 1.5)) {
                    if (run.length > 1) runs.push(run);
                    run = [];
                }
                run.push(`${xOf(s.t)},${yOf(s.nf)}`);
                prevT = s.t;
            }
            if (run.length > 1) runs.push(run);
            for (const r of runs) {
                parts.push(`<polyline points="${r.join(' ')}" fill="none" ` +
                    `stroke="rgba(160,160,160,0.85)" stroke-width="1.2" stroke-dasharray="5 3"/>`);
            }
        }

        const selected = this.selection.col;

        const groups = new Map();
        for (const p of pts) {
            if (!groups.has(p.col)) groups.set(p.col, []);
            groups.get(p.col).push(p);
        }

        // Build per-column decimated point sets (at most 2 pts per pixel column)
        const decimGroups = new Map();
        for (const [col, colPts] of groups) {
            colPts.sort((a, b) => a.time - b.time);
            decimGroups.set(col, this._decimateChartPts(colPts, tMin, tMax, cw, type));
        }

        for (const [col, dPts] of decimGroups) {
            const validPts = dPts.filter(p => valOf(p) != null);
            if (validPts.length < 2) continue;
            const color = this._isPseudoCol(col) ? this._pseudoRing(col) : this._dotColor(col);
            const isHighlighted = !selected || selected === col;
            const strokeW = (selected && selected === col) ? 2.5 : 1;
            const strokeOp = isHighlighted ? 0.65 : 0.15;
            const pointsStr = validPts.map(p => `${xOf(p.time)},${yOf(valOf(p))}`).join(' ');
            parts.push(`<polyline points="${pointsStr}" fill="none" stroke="${color}" stroke-width="${strokeW}" stroke-opacity="${strokeOp}"/>`);
        }

        // Render dimmed circles first, then highlighted on top (SVG painter order)
        const ds = this._dotSize * 3.5;
        for (const [col, dPts] of decimGroups) {
            if (selected && selected === col) continue;
            for (const p of dPts) {
                if (valOf(p) == null) continue;
                parts.push(`<circle cx="${xOf(p.time)}" cy="${yOf(valOf(p))}" r="${ds}" fill="${this._markerFill(p.col)}" fill-opacity="${selected ? 0.10 : 0.90}" stroke="${this._markerStroke(p.col, dotStroke)}" stroke-width="${this._markerStrokeW(p.col, 0.8)}"/>`);
            }
        }
        if (selected) {
            const selPts = decimGroups.get(selected);
            if (selPts) {
                for (const p of selPts) {
                    if (valOf(p) == null) continue;
                    parts.push(`<circle cx="${xOf(p.time)}" cy="${yOf(valOf(p))}" r="${ds * 1.43}" fill="${this._markerFill(p.col)}" fill-opacity="0.95" stroke="${this._markerStroke(p.col, dotStroke)}" stroke-width="${this._markerStrokeW(p.col, 1)}"/>`);
                }
            }
        }

        // Render sent SNR as stars (SNR chart only)
        if (sentPts.length) {
            const starPts = (cx, cy, r) => {
                const inner = r * 0.42;
                const pts = [];
                for (let i = 0; i < 10; i++) {
                    const a = (i * Math.PI / 5) - Math.PI / 2;
                    const rad = i % 2 === 0 ? r : inner;
                    pts.push(`${(cx + Math.cos(a) * rad).toFixed(1)},${(cy + Math.sin(a) * rad).toFixed(1)}`);
                }
                return pts.join(' ');
            };
            const rNorm = ds * 1.5;
            const rSel  = rNorm * 1.43;
            for (const p of sentPts) {
                if (selected && selected === p.col) continue;
                parts.push(`<polygon points="${starPts(+xOf(p.time), +yOf(p.snr), rNorm)}" fill="${this._dotColor(p.col)}" fill-opacity="${selected ? 0.10 : 0.90}" stroke="${dotStroke}" stroke-width="0.8"/>`);
            }
            if (selected) {
                for (const p of sentPts) {
                    if (p.col !== selected) continue;
                    parts.push(`<polygon points="${starPts(+xOf(p.time), +yOf(p.snr), rSel)}" fill="${this._dotColor(p.col)}" fill-opacity="0.95" stroke="${dotStroke}" stroke-width="1"/>`);
                }
            }
        }

        parts.push(`</g>`);   // close the clipped data layer
    }

    _decimateChartPts(colPts, tMin, tMax, pixelWidth, type) {
        // Cluster into one column per ~5 px of chart width. tMin..tMax is the
        // (possibly zoomed) visible window, so the time each column spans shrinks
        // automatically as you zoom in — revealing finer detail at the same
        // on-screen density. Each column keeps its min- and max-value point.
        //
        // colPts is sorted by time. When zoomed in, also keep the nearest point
        // just OUTSIDE each edge so the connecting line is drawn across the plot
        // border (the SVG clip trims the overshoot) instead of stopping at the
        // last visible point and leaving a gap at the sides.
        const CLUSTER_PX = 5;
        const buckets = Math.max(1, Math.round(pixelWidth / CLUSTER_PX));
        const valOf = p => type === 'rssi' ? p.rssi : p.snr;

        let leftN = null, rightN = null;
        const inWin = [];
        for (const p of colPts) {
            if (p.time < tMin) leftN = p;                 // sorted ⇒ last one < tMin
            else if (p.time > tMax) { rightN = p; break; } // first one > tMax
            else inWin.push(p);
        }

        let body = inWin;
        if (inWin.length > buckets * 2) {
            const span = Math.max(1, tMax - tMin);
            const bucketMs = span / buckets;
            const bkts = new Array(buckets);
            for (const p of inWin) {
                const i = Math.min(buckets - 1, Math.max(0, Math.floor((p.time - tMin) / bucketMs)));
                if (!bkts[i]) { bkts[i] = { min: p, max: p }; }
                else {
                    if (valOf(p) < valOf(bkts[i].min)) bkts[i].min = p;
                    if (valOf(p) > valOf(bkts[i].max)) bkts[i].max = p;
                }
            }
            body = [];
            for (const b of bkts) {
                if (!b) continue;
                body.push(b.min);
                if (b.max !== b.min) body.push(b.max);
            }
            body.sort((a, b) => a.time - b.time);
        }
        if (!leftN && !rightN) return body;
        const out = [];
        if (leftN) out.push(leftN);
        out.push(...body);
        if (rightN) out.push(rightN);
        return out;
    }

    showChartTooltip(e, type, pin = false) {
        if (!this.tooltip) return;
        // Note: hover still updates the infobox even while a point is pinned, so
        // the live preview keeps working after a repeater is selected.
        const incomingPts = (type === 'snr' && !this._snrShowIncoming) ? [] : this._visibleChartPoints();
        const sentPts = type === 'snr' ? (this._snrShowOutgoing ? this._visibleSentSnrPts() : []) : [];
        const pts = type === 'snr' ? [...incomingPts, ...sentPts] : incomingPts;
        if (!pts.length) return;
        const svg = type === 'rssi' ? this.rssiChartSvg : this.snrChartSvg;
        if (!svg) return;

        const rect = svg.getBoundingClientRect();
        // Hit-test in layout px (svg.clientWidth), the space the chart drew
        // itself in, even when <body> is CSS-scaled (desktop/text-size zoom).
        // rect.width/clientWidth IS that scale; the positioning block below
        // multiplies back by it.
        const scale = (rect.width && svg.clientWidth) ? rect.width / svg.clientWidth : 1;
        const mx = (e.clientX - rect.left) / scale;
        const my = (e.clientY - rect.top) / scale;
        const { xOf, yOf, tMin: wMin, tMax: wMax } = this._lastDrawGeometry(svg, type);

        let nearest = null, minDist = Infinity;
        for (const p of pts) {
            const v = type === 'rssi' ? p.rssi : p.snr;
            if (v == null) continue;
            if (p.time < wMin || p.time > wMax) continue;   // clipped away — not drawn
            const dx = xOf(p.time) - mx;
            const dy = yOf(v) - my;
            const d = dx * dx + dy * dy;
            if (d < minDist) { minDist = d; nearest = p; }
        }
        if (!nearest || minDist > 1600) { if (!this._tooltipPinned) this.hideChartTooltip(); return; }

        const isSent = sentPts.includes(nearest);
        // A point is a single packet when it's a live point, or a single-reception
        // bucket that carries the packet's exact time/type (_exactTime). Clustered
        // buckets (count > 1) are aggregates over a range.
        const single = !nearest._bucket || nearest._exactTime;
        const tDate = new Date(nearest.time);
        const time = formatWhen(nearest.time);   // dated when not from today
        // Milliseconds only when the time is a real packet timestamp — a clustered
        // bucket's time is a range midpoint, so a sub-second figure would mislead.
        // Wrapped in its own span so the ms (and the dot) can be dimmed.
        const msHtml = single
            ? `<span class="ct-ms">.${String(tDate.getMilliseconds()).padStart(3, '0')}</span>`
            : '';
        const color = this._dotColor(nearest.col);
        const dotShape = isSent
            ? `<span style="color:${color};font-size:13px;line-height:1;margin-right:5px;vertical-align:middle;flex-shrink:0">★</span>`
            : `<span style="display:inline-block;width:9px;height:9px;border-radius:50%;${this._repDotStyle(nearest.col)};margin-right:5px;vertical-align:middle;flex-shrink:0"></span>`;
        const cName = this.contacts.nameForCol(nearest.col);
        const nameHtml = cName ? `<span class="ct-colname">${this._escHtml(cName)}</span>` : '';
        // Packet-type badge — the 2-char payload abbreviation (full type on hover),
        // pushed to the end of the name line. Only for single incoming packets:
        // sent points and clustered buckets carry no single packet type. Live points
        // carry the type directly; single-reception buckets carry the packet hash —
        // resolve the type from the RAM hash table here, and from disk async below.
        const pType = (!isSent && single)
            ? (nearest.type ?? (nearest.hash ? this.model.recentGet(nearest.hash)?.type : null))
            : null;
        const typeBadge = pType
            ? `<span class="ct-type" title="${this._escHtml(pType)}">${this._escHtml(this._abbreviateType(pType))}</span>`
            : '';
        // Cluster (downsampled) points aggregate several receptions into one bucket —
        // show how many fell in this interval, so retransmissions/duplicates are
        // visible in the chart. Sits where the type badge would be for live points.
        const countBadge = (nearest._bucket && nearest.count > 1)
            ? `<span class="ct-type" title="${nearest.count} receptions aggregated in this interval">${nearest.count}×</span>`
            : '';
        // Signal values and time share one line, with the time pushed to the end
        // (matching the 3D map infobox layout).
        const valLine = isSent
            ? `Sent SNR ${this._fmtSnr(nearest.snr)} dB ↗`
            : `SNR ${this._fmtSnr(nearest.snr)} &nbsp; RSSI ${this._fmtSnr(nearest.rssi)}`;
        // Bump a token on every render so a pending async type lookup from a prior
        // hover can't inject into a different point's tooltip.
        const tipTok = this._tipTypeReq = (this._tipTypeReq || 0) + 1;
        this.tooltip.innerHTML =
            `<div class="ct-name">${dotShape}<b>${this._escHtml(this.displayId(nearest.col))}</b>${nameHtml}${typeBadge}${countBadge}</div>` +
            `<div class="ct-sig">${valLine}<span class="ct-time">${time}${msHtml}</span></div>`;
        // Single stored packet whose hash has aged out of the RAM window: fetch its
        // type from disk and inject the badge if still hovering the same point.
        if (!isSent && single && !pType && nearest.hash && this.model.ready) {
            this.model.getHash(nearest.hash).then(h => {
                if (tipTok !== this._tipTypeReq || !h?.type) return;
                if (this.tooltip.style.display === 'none') return;
                const nameEl = this.tooltip.querySelector('.ct-name');
                if (nameEl && !nameEl.querySelector('.ct-type')) {
                    const span = document.createElement('span');
                    span.className = 'ct-type';
                    span.title = h.type;
                    span.textContent = this._abbreviateType(h.type);
                    nameEl.appendChild(span);
                }
            }).catch(() => {});
        }

        // Anchor the infobox to the data point itself (not the cursor/tap, which
        // can land a bit off), centred above it. The tooltip is position:absolute
        // inside <body>; since <body> may carry a transform: scale() (text-size /
        // desktop zoom), convert the point's viewport position into body-local
        // (un-scaled) coordinates so it stays anchored and scrolls with the page.
        this.tooltip.style.display = 'block';
        const nv = type === 'rssi' ? nearest.rssi : nearest.snr;
        // xOf/yOf are in layout px; the dot's viewport position is rect.left +
        // xOf*scale. Convert that to body-local (un-scaled) coordinates for the
        // position:absolute tooltip inside the scaled <body>.
        const body = document.body.getBoundingClientRect();
        const px = (rect.left + xOf(nearest.time) * scale - body.left) / scale;
        const py = (rect.top  + yOf(nv)           * scale - body.top) / scale;
        const tw = this.tooltip.offsetWidth;
        const th = this.tooltip.offsetHeight;
        const margin = 8;
        const viewTop = ((this._barHeight ?? 0) - body.top) / scale;   // (below the filter bar)
        let left = px - tw / 2;
        let top  = py - th - 12;                 // above the point
        if (top < viewTop + margin) top = py + 16; // not enough room above → below it
        left = Math.max(margin, Math.min(left, document.body.clientWidth - tw - margin));
        this.tooltip.style.left = `${left}px`;
        this.tooltip.style.top  = `${top}px`;
        if (pin) {
            this._tooltipPinned = true;
            this.tooltip.classList.add('pinned');
        }
    }

    hideChartTooltip(force = false) {
        // A pinned infobox only hides when explicitly dismissed (force = true).
        if (this._tooltipPinned && !force) return;
        this._tooltipPinned = false;
        if (this.tooltip) {
            this.tooltip.style.display = 'none';
            this.tooltip.classList.remove('pinned');
        }
    }

    // --- Cleanup ---

    startCleanupTimer() {
        this.cleanupInterval = setInterval(() => this.cleanup(), 10000);
    }

    // --- Durable storage: write-through, startup replay, downsampled views ---


    // Decide which database this tab uses. Data is isolated per browser tab so
    // two tabs capturing different devices never share a store (#5). Whenever
    // previous captured data would be brought back, at a normal launch or after a
    // manual reload, the user is asked. Only two kinds of session go on silently:
    // an empty one, and one whose page has died in the Android app.
    async _chooseSession() {
        const adopt = id => {
            try { sessionStorage.setItem('mc_tab', id); } catch (_) {}
            this._tabId = id;
            this._holdTabLock();   // from now on other tabs see that it is in use
            return DB_PREFIX + id;
        };

        // This page replaces one that has died: silently go on with its session.
        if (this._recovering) try { return adopt(JSON.parse(localStorage.getItem('mc_last_tab')).id); } catch (_) {}

        // Manual reload: sessionStorage survives it, so this is the same tab's
        // session. "Duplicate tab" copies sessionStorage too, so the copy sees
        // the ORIGINAL tab's session id here. Continuing it would share one
        // database between two live captures. A live owner answers the ping; a
        // plain reload's previous document is gone and can't.
        let cur = null;
        try { cur = sessionStorage.getItem('mc_tab'); } catch (_) {}
        if (cur && await this._sessionLiveElsewhere(cur)) cur = null;

        // Never bring data back without asking, nor delete it without asking
        // again. After a reload that is this tab's own data; otherwise, at a
        // normal launch, the most recent closed session's. Other sessions with
        // data (e.g. two tabs that captured two devices) are offered later.
        const saved = await this._savedSessions(cur);
        const offer = saved.find(s => s.id === cur) ?? saved[0];
        if (offer) {
            const more = saved.length - 1;
            const load = await this._ask('Load previously captured data?\n\n'
                + `${packets(offer.count)} received, last seen ${new Date(offer.beat).toLocaleString()}.`
                + (more ? `\n\n(${more} other saved capture${more > 1 ? 's' : ''} will be offered next time.)` : ''));
            // An answer may take long. Another tab has asked the same, perhaps,
            // and is using this capture by now.
            const free = async () => !(await this._liveTabIds())?.has(offer.id);
            if (load && await free()) return adopt(offer.id);
            const del = !load && await free() && await this._ask(`Delete ${packets(offer.count)} for good?\n\n`
                + 'OK deletes them. Cancel keeps them, and you will be asked again another time.');
            if (del && await free()) this._deleteSession(offer.id);
            else if (load || del) alert('This capture is open in another tab.');
            else this._updateReg(reg => { if (reg[offer.id]) reg[offer.id].skipped = Date.now(); });
            if (offer.id === cur) cur = null;
        }
        // An empty session of this tab is simply continued.
        return adopt(cur ?? Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
    }

    // confirm(), but only while the page is on screen. A browser answers it with
    // "Cancel" by itself for a page in the background, and also when the user
    // goes to another tab instead of answering.
    async _ask(text) {
        for (;;) {
            await this._onScreen();
            const yes = confirm(text);
            await new Promise(r => setTimeout(r, 100));   // (the page learns a bit later that it is hidden)
            if (yes || !document.hidden) return yes;
        }
    }

    // An animation frame comes only to a page on the screen. And the page gets
    // drawn with it, before the question stops everything.
    _onScreen() { return new Promise(r => requestAnimationFrame(() => setTimeout(r))); }

    // The closed sessions that hold data, the one to offer first at the start:
    // [{ id, count, beat }]. `cur` is this tab's own from before a reload.
    //
    // First brings the registry in line with the databases there are. The
    // browser writes localStorage to disk about once a minute, so a session that
    // was killed early counts 0 in it or is missing, and one that was cleared
    // may still count. And when it deletes data for lack of space, localStorage
    // stays.
    async _savedSessions(cur) {
        const live = await this._liveTabIds(), reg = this._readReg(), now = Date.now();
        live?.delete(cur);   // (held by the page before the reload)
        // Where that can't be told, a session that was seen a moment ago may be open.
        const inUse = id => live ? live.has(id) : id !== cur && now - (reg[id]?.beat ?? 0) < 60000;

        let dbs = null;
        try {
            dbs = (await indexedDB.databases()).map(d => d.name).filter(n => n.startsWith(DB_PREFIX)).map(n => n.slice(DB_PREFIX.length));
        } catch (_) {}   // not in every browser
        const found = {}, empty = [];
        for (const id of dbs ?? Object.keys(reg)) {
            if (inUse(id)) continue;
            const count = await PacketStore.count(DB_PREFIX + id), known = reg[id];
            const beat = known?.beat ?? parseInt(id.slice(0, 8), 36);   // (an id begins with the time it was made)
            if (count && !known?.count) found[id] = reg[id] = { beat, count, open: true };
            else if (count === 0) {
                if (known) known.count = 0;   // (Auto-remove has done its job, for instance)
                if (now - beat > 10 * 60 * 1000) empty.push(id);
            }
        }
        for (const id of empty) this._deleteSession(id);
        const gone = dbs ? Object.keys(reg).filter(id => !dbs.includes(id) && !inUse(id)) : [];
        const lost = gone.map(id => reg[id]).filter(e => e?.count);
        for (const id of gone) delete reg[id];
        this._updateReg(r => { Object.assign(r, found); for (const id of gone) delete r[id]; });
        if (lost.length) {
            await this._onScreen();
            alert('Captured data has been deleted by the browser:\n\n'
                + lost.map(e => `${packets(e.count)}, last seen ${new Date(e.beat).toLocaleString()}`).join('\n')
                + '\n\nBrowsers do that when the device runs short of free space (below about 2 GB). Export the captures you want to keep.');
        }

        const closed = Object.entries(reg).filter(([id]) => !inUse(id));
        this._uncleanEnd = closed.some(([, e]) => e?.open);
        return closed.filter(([, e]) => e?.count > 0).map(([id, e]) => ({ id, ...e }))
            .sort((a, b) => (a.skipped ?? 0) - (b.skipped ?? 0) || b.beat - a.beat);
    }

    // Session ids currently held open by a live same-origin tab (each tab holds a
    // `mc-tab-<id>` Web Lock for its lifetime). Web Locks are unaffected by
    // background timer throttling, so this is a reliable "is that tab alive?"
    // check where the heartbeat timestamp isn't. Null if the API is absent. The
    // Android app has one page only, so there any other session is closed.
    async _liveTabIds() {
        if (window.AndroidScreen) return new Set();
        try {
            const { held } = await navigator.locks.query();
            return new Set(held.map(l => l.name).filter(n => n.startsWith('mc-tab-')).map(n => n.slice(7)));
        } catch (_) { return null; }
    }

    // Hold a lock named for this tab's session for the tab's whole lifetime (the
    // callback never resolves), so other tabs' _liveTabIds() can see it is alive.
    // Auto-released by the browser when the tab closes.
    _holdTabLock() {
        try { navigator.locks?.request?.('mc-tab-' + this._tabId, () => new Promise(() => {})); } catch (_) {}
    }

    // Is session `id` currently open in another live tab? Asks over a
    // BroadcastChannel and waits briefly for that tab to answer (see
    // _answerSessionPings). Only a live document can answer — unlike a Web Lock,
    // which a just-reloaded page's predecessor may still appear to hold.
    async _sessionLiveElsewhere(id) {
        if (typeof BroadcastChannel === 'undefined') return false;
        let ch;
        try {
            ch = new BroadcastChannel('mc-session');
            const nonce = Math.random().toString(36).slice(2);
            return await new Promise(resolve => {
                const t = setTimeout(() => resolve(false), 300);
                ch.onmessage = e => {
                    if (e.data?.type === 'here' && e.data.nonce === nonce) { clearTimeout(t); resolve(true); }
                };
                ch.postMessage({ type: 'who', id, nonce });
            });
        } catch (_) {
            return false;
        } finally {
            try { ch?.close(); } catch (_) {}
        }
    }

    _answerSessionPings() {
        if (typeof BroadcastChannel === 'undefined' || this._sessionChan) return;
        try {
            this._sessionChan = new BroadcastChannel('mc-session');
            this._sessionChan.onmessage = e => {
                if (e.data?.type === 'who' && e.data.id === this._tabId)
                    this._sessionChan.postMessage({ type: 'here', id: this._tabId, nonce: e.data.nonce });
            };
        } catch (_) {}
    }

    _readReg() { try { return JSON.parse(localStorage.getItem('mc_db_reg') || '{}'); } catch (_) { return {}; } }
    _updateReg(change) {
        const reg = this._readReg();
        change(reg);
        try { localStorage.setItem('mc_db_reg', JSON.stringify(reg)); } catch (_) {}
    }

    _deleteSession(id) {
        try { indexedDB.deleteDatabase(DB_PREFIX + id); } catch (_) {}
        this._updateReg(reg => { delete reg[id]; });
    }

    // Mark this session alive and record its packet count, so a later launch can
    // offer to resume it. The recorded count is what the resume prompt keys off,
    // so callers update it right after the count changes (e.g. after a CSV
    // import) rather than waiting for the next tick. `open` = packets are being
    // written, so if this is the last word of the session, it was cut short.
    _dbHeartbeat() {
        if (!this._heartbeat) return;   // not yet, or nothing is stored
        try {
            const beat = Date.now(), { ready } = this.model;
            localStorage.setItem('mc_last_tab', JSON.stringify({ id: this._tabId, beat }));
            this._updateReg(reg => {
                const count = ready ? this.totalRxCount : reg[this._tabId]?.count ?? 0;   // what is on disk
                reg[this._tabId] = { beat, count, open: !!this.device || !ready };
            });
        } catch (_) {}
    }

    // The page is being hidden or unloaded — Android may now freeze or kill the
    // WebView without further notice. Write the capture buffers and the session
    // registry (the resume prompt keys off its packet count) right away instead
    // of on the next flush/heartbeat timer.
    _persistOnHide() {
        this.devicePos.release();
        try { this.model.persistNow(); } catch (_) {}
        this._dbHeartbeat();
    }

    _startDbHeartbeat() {
        this._answerSessionPings();
        this._heartbeat = setInterval(() => { this._dbHeartbeat(); this._checkSaving(); }, 15000);   // runs for the app's lifetime
        this._dbHeartbeat();
    }

    // Packets that can't be written to disk wait in memory, and are gone if the
    // app is closed. Speak up when that has lasted for half a minute, also with
    // the screen off.
    _checkSaving() {
        this._stuckBeats = this.model.stuck ? (this._stuckBeats ?? 0) + 1 : 0;
        // What has been read from disk since then lacks them: once more, now that they are saved.
        if (this.model.stuck) this._viewsLack = true;
        else if (this._viewsLack) this._refreshWideView(false, true);
        if (this._serviceKept && !this.model.stuck) this._stopCaptureServiceIfIdle();
        const stuck = this._stuckBeats > 2;
        if (stuck === !!this._notSaving) return;
        this._notSaving = stuck;
        document.getElementById('saveWarn')?.classList.toggle('hidden', !stuck);
        this._refreshNativeStatus();
        this._showSaveAlarm(stuck);
    }

    // The alarm about the captured data: that packets can't be saved, as long as
    // that lasts, and what has been deleted, until the user has read it.
    _showSaveAlarm(sound) {
        const el = document.getElementById('saveAlarm');
        if (!el) return;
        el.querySelector('.disconnect-alarm-title').textContent = this._notSaving ? "Packets can't be saved" : 'Captured data was deleted';
        el.querySelector('.disconnect-alarm-msg').textContent = [this._deletedNote, this._notSaving &&
            'The storage of this device is probably full. The packets are kept in memory for now and will be saved as soon as there is space again. Don\'t close the app before that, or they are lost.'
        ].filter(Boolean).join(' ');
        el.classList.toggle('hidden', !this._deletedNote && !this._notSaving);
        if (sound) this._playDisconnectAlarm();
    }

    // The browser had closed the database, because it couldn't write (disk full)
    // or because the data was deleted, and now it is open again.
    async _onStorageBack(deleted) {
        const before = this.totalRxCount;
        if (deleted) {
            this.totalRxCount = this.model.saveAgain(
                this._sentSnrHistory.map(({ time, snr, col, label, lat, lon }) => ({ time, snr, rawId: col, label, lat, lon })));
        }
        this.contacts.schedulePersist();
        await this._refreshWideView();   // (saves what has been waiting)
        this._updateStats();
        this._dbHeartbeat();
        this._stuckBeats = 0;
        this._checkSaving();
        if (!deleted || !before) return;
        this._deletedNote = 'The browser has deleted the packets captured so far, most likely because this device is short of free space (below about 2 GB). '
            + `The last ${this.totalRxCount} of ${before} were still in memory and have been saved again.`;
        this._showSaveAlarm(true);
    }

    async _initStore() {
        // IndexedDB is a hard requirement (available everywhere, including
        // private modes) — a failed open means a broken browser profile or
        // disabled site storage. Say so loudly rather than degrade silently; the
        // model goes dead (write-through becomes a no-op so buffers can't grow
        // unbounded) and the app keeps its pre-storage RAM-only behaviour.
        const ok = await this.model.open(await this._chooseSession());
        if (!ok) {
            alert('Storage error: the browser refused to open IndexedDB, so captured data cannot be saved or paged.\n\n'
                + (this.model.lastError?.message ?? 'Unknown cause')
                + '\n\nCheck that site data/storage is not blocked for this site.');
            return;
        }
        this._loading = true;
        this._updateClearBtn();
        try { await this._loadStored(); }
        finally {
            this._loading = false;
            this._updateClearBtn();
        }
        this._startupDone = true;
        this._takeNativeImports();
        // No periodic wide-view tick: charts, map and table page 0 are all kept
        // current in RAM (bucket/cell upserts + the live row tail); writes flush
        // themselves via the model's debounced flush. Disk is only read on view changes.
    }

    // The database is open: take over what it holds.
    async _loadStored() {
        this.model.onQuotaExceeded = () => this._onStorageQuota();
        this.model.onBack = deleted => this._onStorageBack(deleted);
        if (this._uncleanEnd) this.model.startNewLog().then(ok => {
            if (ok) this._updateReg(reg => { for (const id in reg) if (id !== this._tabId) delete reg[id].open; });
        });
        try {
            const totals = await this.model.getKV('totals');
            if (totals && Number.isFinite(totals.totalRxCount)) this.totalRxCount = totals.totalRxCount;
        } catch (_) {}
        // Fallback when the persisted counter is missing or 0 but the DB holds
        // data. This happens for a store first captured by an older build (no
        // 'totals' KV), or one that was resumed once while the counter was absent
        // — _replayWindow then pins totalRxCount to the (0) KV value and the next
        // flush writes 0 back, making it permanent. Derive the count from disk, so
        // that the header and the question at the next start reflect the data
        // that's actually there.
        if (!this.totalRxCount) {
            try {
                const n = await this.model.countHashes();
                if (n > 0) this.totalRxCount = n;
            } catch (_) {}
        }
        // Start the heartbeat only after counters are restored, so its first write
        // records the real packet count — not a transient 0 (the question at the
        // next start keys off this count).
        this._startDbHeartbeat();
        // Restore persisted contacts (names, GPS, types) so the repeater map
        // markers and column names survive a reload / renderer-crash rebuild.
        try {
            this.contacts.restore(await this.model.getKV('contacts'));
        } catch (_) {}
        // Resuming a data-bearing session (the "Load previously captured data?"
        // prompt, or a silent crash-recover) replays the recent window and
        // rebuilds every view off disk — slow for a big capture. Show the same
        // non-blocking loading toast as a CSV import so the resume doesn't look
        // frozen. Gated on totalRxCount > 0, which is only set when the opened DB
        // actually holds data (0 on a fresh start, so nothing flashes there); the
        // toast also has its own 250 ms arm delay for small captures.
        const doneLoading = this.totalRxCount > 0 ? this._beginLoadingModal() : () => {};
        try {
            // Not collecting on startup: freeze the chart at the newest stored point
            // (+1 s) so restored history fills the view instead of being squashed
            // against the left edge while the right edge tracks the wall clock. Use the
            // newest time on DISK — _lastDataTime only reflects the recent RAM replay
            // window, and restored data can be far older than that. Set before the
            // replay (its RAM window is measured from this clock, so an old
            // session isn't replayed empty), the first render and the wide-view
            // rebuild so all of them use this window.
            try {
                const span = await this.model.obsSpan(-Infinity, Infinity);
                if (span && !this._collecting) this.windows.frozenAt = span.max + 1000;
                // A resumed session holding data older than a finite
                // Auto-remove: the next cleanup tick would delete what the
                // user just chose to load — keep it, as an import does.
                // Only when ALL of it is older (an old session): a capture
                // that merely ran longer than its Auto-remove — e.g. after a
                // reload or crash recovery — keeps the user's setting.
                // (A packet from when the device's clock was ahead says nothing.)
                const past = isFinite(this.windows.retentionMs) && await this.model.obsSpan(-Infinity, Date.now());
                if (past && past.max < Date.now() - this.windows.retentionMs) this._disableAutoRemove();
            } catch (_) {}
            this._ageChecked = true;   // (cleanup() has waited for that)
            try { await this._replayWindow(); } finally { this._replayed = true; }
            this._scheduleChartRender();
            this._renderMsgTable();
            this._renderRepTable();
            this._updateStats();
            this._updateMapPins();   // contacts restored above ⇒ show repeater markers
            await this._refreshWideView();
            this._updateEmptyState();
        } finally {
            doneLoading();
        }
    }

    // Rebuild the in-RAM render window from disk by replaying the most recent
    // observations through the normal ingest path, so columns / collision state
    // reconstruct identically. Used on startup and after a renderer-crash reload.
    async _replayWindow() {
        const w = this.windows.ramWindowMs(this.model.ready);
        // Measured from the chart clock: while frozen (a resumed old session),
        // the RAM window must end at the newest data, not at the wall clock.
        const from = isFinite(w) ? this.windows.now() - w : -Infinity;
        const obsList = [];
        await this.model.eachObs(from, Infinity, r => { obsList.push(r); });
        if (obsList.length) {
            const hashMeta = new Map();
            for (const h of new Set(obsList.map(o => o.hash))) {
                const rec = await this.model.getHash(h);
                if (rec) hashMeta.set(h, rec);
            }
            const savedTotal = this.totalRxCount, savedUnsaved = this._unsavedRxCount;
            for (const o of obsList) {
                const hm = hashMeta.get(o.hash) ?? {};
                this._ingestPacket(o.hash, o.rawId, hm.type ?? null, o.rawHex ?? hm.rawHex ?? null,
                    o.snr ?? null, o.rssi ?? null, hm.meta ?? {}, null,
                    { source: 'replay', timestamp: o.time,
                      lat: o.lat ?? undefined, lon: o.lon ?? undefined, remoteSnr: o.remoteSnr });
            }
            // Counters are authoritative from kv, not from the (windowed) replay.
            this.totalRxCount = savedTotal; this._unsavedRxCount = savedUnsaved;
        }
        await this.model.eachSent(from, Infinity, r => {
            this._sentSnrHistory.push({ time: r.time, snr: r.snr, col: r.rawId, label: r.label, lat: r.lat ?? null, lon: r.lon ?? null });
        });
        this._ramSince = from;
    }

    // Write-through: hand an observation (and, for a new hash, its
    // path-invariant payload) to the model, which buffers and batch-flushes it.
    _ingestToStore(o, isNewHash) {
        this.model.bufferObservation({
            time: o.now, hash: o.hash, rawId: o.repeater, rawHex: o.rawHex ?? null,
            snr: o.snr ?? null, rssi: o.rssi ?? null,
            lat: o.loc?.lat ?? null, lon: o.loc?.lon ?? null,
            ...(o.remoteSnr != null ? { remoteSnr: o.remoteSnr } : {}),
        }, isNewHash ? { hash: o.hash, firstSeen: o.now, type: o.type ?? null, meta: o.meta ?? null } : null);
    }

    _onStorageQuota() {
        // Packets can't be written: make room by deleting the OLDEST quarter of
        // the stored time span — measured on the data, not the wall clock,
        // which would wipe an imported or resumed historical capture entirely
        // (and ignored Auto-remove "Never"). The batch that failed was put back
        // into the model's buffers and is written by the flush after the prune.
        // An export that is reading the capture right now shall still get it all.
        if (this._quotaPruning || !this.model.ready || this.model.stuck) return;   // (or it hasn't helped)
        this._quotaPruning = true;
        let cutoff;
        Promise.resolve(this._gathering).catch(() => {})
            .then(() => this._pruning)   // (see cleanup)
            .then(() => this.model.obsSpan(-Infinity, Infinity))
            .then(span => {
                if (!span || !(span.max > span.min)) return 0;
                return this.model.pruneOlderThan(cutoff = span.min + (span.max - span.min) / 4);
            })
            .then(n => {
                if (n) {
                    // Memory and the views have those as well.
                    for (const [hash, d] of this.model.recentEntries()) if (d.lastSeen < cutoff) this.model.recentDelete(hash);
                    this._dropOldPoints(cutoff, cutoff);
                    this._refreshWideView(false, true).then(() => { this._rebuildAfterPrune(); this._scheduleLiveRender(); });
                    this._madeRoom = (this._madeRoom ?? 0) + n;
                    this._deletedNote = `The storage is full, so the oldest ${packets(this._madeRoom)} of this capture have been deleted to make room for new ones. `
                        + 'To keep the others, free some space on this device, or export the capture.';
                    this._showSaveAlarm(true);
                }
                return this.model.flush();
            })
            .catch(e => console.warn('Quota prune failed:', e))
            .finally(() => { this._quotaPruning = false; });
    }

    // Resolve a rawId to an existing column WITHOUT mutating the column model
    // (used to colour downsampled overlay points; live ingest uses
    // findOrCreateColumn, which may promote/merge).
    _resolveColReadonly(rawId) {
        return ColumnKey.resolveColumnReadonly(rawId, this.columns.list);
    }

    // (Re)build the disk render caches (chart overlay, map grid, paginated table)
    // for the current Display window. Called on Display-window change. Pre-ready
    // the caches stay empty and the views render from the RAM tail alone (same
    // code path, no separate branch). `keepView`: only the time the views reach
    // back to has changed, so leave the user where they are.
    async _refreshWideView(showLoading = false, keepView = false) {
        if (!this.model.ready) return;
        // Switching to a wide/"All" window over a big capture rebuilds the map,
        // table and chart caches off disk — slow enough to want a spinner. Only
        // armed for the user-initiated Display change (showLoading).
        const doneLoading = showLoading ? this._beginLoadingModal() : () => {};
        const view = this._lastMapView;
        this.mapCache.dropLayers();     // window changed → recompute the base layer
        if (!keepView) this.charts.dropLayers();   // window changed → rebuild the bucket cache
        await this.model.flush();
        this._viewsLack = this.model.stuck;   // (see _checkSaving)
        const boundary = Date.now();    // rewind the tail base only after caches land
        try {
            await Promise.all([
                this.mapCache.refresh(view?.bbox, view?.mpp),   // spatial downsample for the 3D map
                this._loadTablePage(keepView ? this.table.nextPage : 0, true),   // paginate the packet table over disk
                this.charts.rebuildBase(),    // time-bucket cache for the 2D charts
                this.charts.rebuildZoomLayer(),   // (if they are zoomed)
            ]);
            // Rewind the table's tail boundary to the pre-rebuild instant so the
            // live tail and the rebuilt caches can't leave a gap between them.
            this.table.rewindCacheAt(boundary);
            // The hash count is now authoritative for on-disk data, so the empty
            // state can resolve correctly even when nothing is in the RAM window
            // (e.g. imported/restored history older than it).
            this._updateEmptyState();
        } catch (e) {
            console.warn('Wide-view rebuild failed:', e);
        } finally {
            doneLoading();
        }
    }

    // --- 2D-chart bucket cache -------------------------------------------
    // Lives in this.charts (ChartCache): the base/zoom bucket layers, the live
    // upsert folding, the render-array derivation and the disk sent layer are
    // all private there; app-level concerns are injected in the constructor.

    // Restore Seen Repeaters entries from the disk chart layer. The live model
    // (column stats) exists only in RAM, bounded by the RAM window (~60 min):
    // when a repeater's points age out of it, cleanup's _rebuildAfterPrune
    // drops its numbers. But the Display window can be wider ("All"), where
    // those repeaters are still in range and live on disk — so re-seed them from
    // the (incrementally maintained, Display-window) chart cache. Runs both on a
    // fresh base build (Display change / startup) and after every prune. Live
    // entries are exact and win; only count/maxes are widened from disk.
    // Restored last SNR/RSSI are the real newest readings (the bucket records the
    // last value per metric, like live ingestion); only lastSeen is approximate
    // (≈ the newest bucket's midpoint).
    _restoreRepStatsFromBase() {
        // Not while a capture is being loaded, or its packets that are kept in
        // memory would be added to a count they are in already; nor before all the
        // columns are known. It is called again after that.
        if (!this._replayed || this._seeding) return;
        // No base yet (e.g. it was dropped and not rebuilt): kick a rebuild so the
        // Seen Repeaters table can be re-seeded from disk once it lands, instead of
        // silently staying empty after the RAM tail ages out.
        const agg = this.charts.aggregateRepeaterStats();
        if (!agg) { if (this.model.ready) this.charts.ensureBase(); return; }
        const changed = this.columns.mergeDiskAggregates(agg);
        // Forget those the tables would show though neither disk nor memory has a
        // packet of theirs any more: it has been deleted, and now the window
        // reaches back that far. (Those older than the window are only hidden. An
        // ambiguous one, "a/b", needs its parts, or it would turn into one.)
        const kept = new Set([...agg.keys(), ...this.chartPoints.map(p => p.col)]);
        for (const col of [...kept]) for (const part of col.split('/')) kept.add(part);
        const cutoff = this.windows.displayCutoff();
        const gone = [...this.columns.statsEntries()].filter(([col, d]) => d.lastSeen >= cutoff && !kept.has(col)).map(([col]) => col);
        for (const col of gone) this.columns.remove(col);
        if (changed || gone.length) {
            this._sortColumns();
            this._redrawTables();
            this._updateStats();
            this._markersChanged();
        }
    }

    // --- 3D-map spatial cell cache ----------------------------------------
    // Lives in this.mapCache (MapCache): the base/detail cell layers, live
    // upsert folding and the density-driven LOD refresh are all private there;
    // app-level concerns are injected in the constructor.

    // --- Packet table pagination over disk history (wide / "All" view) ---
    // The page snapshot, pager counts, narrow index and the snapshot∪recent
    // union reads live in this.table (TableCache).


    // Repaginate the table from page 0 when the narrowing (filter or selection)
    // changed. Called from both the filter and the selection paths. (Also when a
    // repeater in question has got another label: then the page stays.)
    _repaginateIfNarrowChanged(page = 0) {
        if (!this.table.narrowKeyChanged()) return null;
        if (this.model.ready) return this._loadTablePage(page, true);   // async — callers may await it
        // Pre-ready there is no pager yet, but the live tail still skips
        // narrowed-out rows — re-render so widening brings them back into the DOM.
        this._renderMsgTable();
        return null;
    }

    // Load one table page (TableCache does the disk work), then re-apply the
    // app-side consequences: page-0 column re-sort and the DOM refresh.
    async _loadTablePage(page, reset = false) {
        if (!this.model.ready) return;
        if (!await this.table.loadPage(page, reset)) return;   // (the call that has overtaken it draws)
        // Page 0 recomputed the first-page column counts (sort key #2) — re-order
        // the columns now so freshly loaded data ranks immediately.
        if (this.table.page === 0) this._sortColumns();
        if (this._tablesHeld()) this._scheduleLiveRender(); else this._renderMsgTable();
        this._refreshTablePager();
        this._updateStats();
    }

    // Insert / update / remove the prev-next pager beneath the packet table.
    _refreshTablePager() {
        const scroll = this.msgTableHead?.closest('.msg-table-scroll');
        if (!scroll) return;
        let pager = document.getElementById('msgTablePager');
        // Only show the pager when there is more than one page — a single page
        // (the common live case) reads like the old scrollable table.
        const showPager = this.table.pageCount > 1;
        if (!showPager) { pager?.remove(); return; }
        if (!pager) {
            pager = document.createElement('div');
            pager.id = 'msgTablePager';
            pager.className = 'msg-table-pager';
            pager.innerHTML = '<button id="msgPagePrev" class="pager-btn">‹ Newer</button>'
                + '<span id="msgPageInfo" class="pager-info"></span>'
                + '<button id="msgPageNext" class="pager-btn">Older ›</button>';
            scroll.parentNode.insertBefore(pager, scroll.nextSibling);
            pager.querySelector('#msgPagePrev').addEventListener('click', () => this._loadTablePage(this.table.page - 1));
            pager.querySelector('#msgPageNext').addEventListener('click', () => this._loadTablePage(this.table.page + 1));
        }
        const narrowTag = (this.table.narrowed || this.table.textFiltered)
            ? (this.selection.col ? ' (selected)' : ' (filtered)') : '';
        pager.querySelector('#msgPageInfo').textContent =
            `Page ${this.table.page + 1} / ${this.table.pageCount}${narrowTag}`;
        pager.querySelector('#msgPagePrev').disabled = this.table.page <= 0;
        pager.querySelector('#msgPageNext').disabled = this.table.page >= this.table.pageCount - 1;
    }

    cleanup() {
        // Disk retention runs on the wall clock (it deletes real history); the
        // RAM window follows the chart clock, so a frozen (paused / imported /
        // resumed) session doesn't expire its RAM set — Seen Repeaters, Active
        // and the repeater table would go empty while the charts still show it.
        const wallNow = Date.now();
        const now = this.windows.now();
        // RAM is bounded by the render budget (and never exceeds retention).
        // Disk keeps full history when Auto-remove is "Never"; when it is finite,
        // history is truly deleted from disk too.
        // (Not before _initStore has looked whether that would be all of the
        // capture that the user has just chosen to load.)
        // One at a time: after a long capture it can take a while. It ends when
        // Auto-remove is changed meanwhile, for an import of older packets too.
        const age = this.windows.retentionMs;
        if (isFinite(age) && this.model.ready && this._ageChecked && !this._pruning) {
            this._pruning = this.model.pruneOlderThan(wallNow - age, () => this.windows.retentionMs === age)
                .then(n => { if (n) this._recount(); }).finally(() => { this._pruning = null; });
        }
        // Safety net: if the wide/All chart cache went missing (a failed rebuild)
        // it would otherwise stay null until the next Display change, freezing the
        // charts. Re-establish it here too, in case no packet arrives to do so.
        if (this.model.ready && !this.charts.hasBase) this.charts.ensureBase();
        // Likewise the map and the table, if something couldn't be read.
        this.mapCache.retry();
        if (this.table.failedPage != null) this._loadTablePage(this.table.failedPage, true).catch(() => {});
        const lifetime = this.windows.ramWindowMs(this.model.opened);
        this._ramSince = Math.max(this._ramSince, now - lifetime);
        // The Display window moves on. While the number of packets in it comes
        // from the table (see _updateStats), count them again, and likewise if that
        // number makes the pages or is given next to the packet filter. (With "All"
        // it is counted when some have been deleted, see above.)
        if (this.windows.frozenAt == null && isFinite(this.windows.displayMs)
                && (!this._ramHasDisplay() || this.table.pageCount > 1 || this.table.filterTotal != null)
                && this.model.ready && !document.hidden) this._recount();
        const toRemove = [];
        for (const [hash, data] of this.model.recentEntries()) {
            if (now - data.lastSeen > lifetime) toRemove.push(hash);
        }

        if (!toRemove.length) {
            // No recent-window packets expired, but chartPoints / map points may still need pruning
            if (isFinite(lifetime)) {
                const before = this.chartPoints.length;
                this._dropOldPoints(now - lifetime);
                if (this.chartPoints.length !== before) this._rebuildAfterPrune();
            }
            const prev = this.columns.list.join('|');
            this._sortColumns();
            if (this.columns.list.join('|') !== prev) this._scheduleLiveRender();
            return;
        }

        for (const hash of toRemove) {
            document.getElementById(`row-${hash}`)?.classList.add('row-removing');
            document.getElementById(`detail-${hash}`)?.remove();
        }

        setTimeout(() => {
            const cutoff = this.windows.now() - lifetime;
            for (const hash of toRemove) {
                const data = this.model.recentGet(hash);
                if (data && data.lastSeen <= cutoff) this.model.recentDelete(hash);
            }
            if (isFinite(lifetime)) this._dropOldPoints(cutoff);
            this._rebuildAfterPrune();
            this._sortColumns();
            this._redrawTables();
            this._updateStats();
            this._updateEmptyState();
        }, 400);
    }

    // Forget the points older than `cutoff` — but outgoing ones, of which there
    // are few, not before they leave the Display window: unlike the others, the
    // charts and the map don't keep them (see charts.hasSent).
    _dropOldPoints(cutoff, sentCutoff = Math.min(cutoff, this.windows.displayCutoff())) {
        this.chartPoints = this.chartPoints.filter(p => p.time >= cutoff);
        this._sentSnrHistory = this._sentSnrHistory.filter(p => p.time >= sentCutoff);
        this.signalMap?.purgeOlderThan(cutoff, sentCutoff);
    }

    // Count the packets of the Display window on disk again: they leave it as
    // time goes by, or have been deleted.
    _recount() {
        const before = this.table.hashCount;
        this.table.recount().then(offEnd => {
            if (offEnd) return this._loadTablePage(this.table.pageCount - 1);
            if (this.table.hashCount < before) this._scheduleLiveRender();
            this._refreshTablePager();
            this._updateStats();
        }).catch(e => console.warn('Recount failed:', e));
    }

    // The columns of the packets that the charts show. With a wide Display window
    // memory has lost many of these packets by now.
    _shownCols() {
        return new Set([...this.charts.rawIds()].map(id => this._resolveColReadonly(id)));
    }

    // After chartPoints have been pruned: dissolve stale collision columns,
    // recompute repeater stats, and clean up empty columns. The evidence for a
    // label are the packets in memory and those that the charts show. (Otherwise
    // two repeaters of which only the short id they share has been heard in the
    // last hour would become one.) While the charts are being read from disk, nobody
    // knows what they will show: it is done after that.
    _rebuildAfterPrune() {
        this._pruneDue = this.model.ready && !this.charts.hasBase;
        if (this._pruneDue) return;
        // Step 1: Demote specific columns whose precise label has no remaining evidence.
        // Example: column "1234" promoted from "12"; if the "1234" packet expired but
        // "12" packets remain, the column label must revert to "12".
        const longest = new Map();   // column → the longest id that its packets have come with
        const note = (col, rawId) => {
            if (rawId && this.idPrecision(rawId) > this.idPrecision(longest.get(col) ?? '')) longest.set(col, rawId);
        };
        for (const p of this.chartPoints) note(p.col, p.rawId);
        for (const rawId of this.charts.rawIds()) note(this._resolveColReadonly(rawId), rawId);
        for (const col of [...this.columns.list]) {
            if (col.includes('/') || col === 'direct' || col === 'unknown') continue;
            const bestRawId = longest.get(col);
            if (bestRawId && this.idPrecision(bestRawId) < this.idPrecision(col)) {
                const oldCol = col;
                this.columns.rename(oldCol, bestRawId);
                // Mirror the demotion into every collision key that had oldCol as a component
                for (const ck of [...this.columns.list]) {
                    if (!ck.includes('/')) continue;
                    const comps = ck.split('/');
                    if (!comps.includes(oldCol)) continue;
                    const newCk = ColumnKey.collisionKeyOf(comps.map(c => c === oldCol ? bestRawId : c));
                    if (newCk !== ck) this.columns.rename(ck, newCk);
                }
            }
        }

        // Step 2: Dissolve collision columns whose component set shrank
        const activeSpecific = new Set([...this._shownCols()].filter(c => !c.includes('/')));
        for (const p of this.chartPoints) {
            if (!p.col.includes('/')) activeSpecific.add(p.col);
        }

        for (const col of [...this.columns.list]) {
            if (!col.includes('/')) continue;
            const comps = col.split('/');
            const survivors = comps.filter(c => activeSpecific.has(c));
            if (survivors.length === comps.length) continue; // nothing changed

            if (survivors.length > 1) {
                // Shrink: e.g. "A/B/C" → "A/C"
                this.columns.rename(col, survivors.sort().join('/'));
            } else if (survivors.length === 1) {
                // Dissolve: "A/B" → "B"
                this.columns.rename(col, survivors[0]);
            } else {
                // All specific siblings expired — release orphaned ambiguous points
                // back to their original raw prefix so they form their own column
                for (const p of this.chartPoints) {
                    if (p.col !== col) continue;
                    const rId = p.rawId ?? col;
                    if (!this.columns.has(rId)) this.columns.add(rId);
                    p.col = rId;
                }
                for (const data of this.model.recentValues()) {
                    const entry = data.repeaters.get(col);
                    if (!entry) continue;
                    const rId = entry.rawId ?? col;
                    if (!data.repeaters.has(rId)) data.repeaters.set(rId, entry);
                    data.repeaters.delete(col);
                }
                this.signalMap?.splitPoints?.(col, p => p ?? col);
                this.columns.remove(col);
            }
        }

        // Step 3: Recompute stats for all remaining columns from the pruned chartPoints;
        // that also removes columns that now have count=0, unless the charts show them.
        // (First those that no packet speaks for any more. Otherwise the packets with
        // a short id would be taken for theirs.)
        for (const col of [...this.columns.list]) {
            if (!col.includes('/') && !activeSpecific.has(col)) this.columns.recomputeFromPoints(col, this.chartPoints);
        }
        const shown = this._shownCols();
        for (const col of [...this.columns.list]) {
            this.columns.recomputeFromPoints(col, this.chartPoints, shown.has(col));
        }

        // Column keys changed (demotions/dissolves) — re-derive the chart render
        // array so its cached col fields match the new column model.
        this.charts.scheduleDerive();

        // Step 3 above dropped the numbers of every repeater whose points aged out of
        // the RAM window — but with a Display window wider than that window (e.g. "All"),
        // those repeaters are still in range and live on disk. Re-seed them from
        // the disk chart cache so Seen Repeaters / the stats count keep showing
        // the whole Display window, not just the recent RAM tail. (This was the
        // cause of "only 3 repeaters until I toggled Display": the restore ran
        // only on a Display change, never after a routine prune.)
        this._restoreRepStatsFromBase();
        // Likewise refresh the Received Packets table from disk. Its page-0
        // snapshot is otherwise only reloaded on a Display change, so once the
        // live RAM tail ages out (long session with Auto-remove "Never" / a wide
        // Display window) the table would go empty even though the history is
        // still on disk — unlike the charts/map, which read disk-backed caches.
        if (this.model.ready) this._loadTablePage(this.table.nextPage);
        this._markersChanged();
    }

    _clearAllData() {
        // A zoom into the old data would leave the charts on an empty window
        // (and "Reset zoom" showing) after a Clear or for the next import.
        this._clearChartZoom();
        this._chartFullWindow = null;
        // model.clearAll() below wipes the recent window, write buffers and disk.
        this.chartPoints = [];
        this._sentSnrHistory = [];
        this.charts.clear();
        this.table.clear();
        this.mapCache.clear();
        this._lastMapView = null;
        this.totalRxCount = 0;
        this._unsavedRxCount = 0;   // nothing left to lose — disarm the beforeunload warning
        this._lastDataTime = 0;
        this.model.clearAll();
        this._dscSeq = 0;
        this.columns.clear();
        this.selection.select(null);
        this._mapPins.clear();
        // Contacts are data too — wipe them from RAM now and cancel any pending
        // persist so it can't re-write them after store.clearAll() empties the DB.
        this.contacts.clear();
        this.signalMap?.selectColumn(null);
        this.signalMap?.clearPoints?.();
        if (this.msgTableBody) this.msgTableBody.innerHTML = '';
        if (this.msgTableHead) this.msgTableHead.innerHTML = '';
        document.getElementById('msgFilterBar')?.classList.add('hidden');
        this._scheduleChartRender();
        this._renderRepTable();
        this._updateStats();
        this._updateContactsCount();
        this._updateMapPins();
        this._updateEmptyState();
        this._dbHeartbeat();   // record the now-empty count so a reload won't offer to resume
        // Re-create the (now empty) chart/map cache layers so live upserts have
        // somewhere to land — nothing else rebuilds them outside Display changes.
        this._refreshWideView();
        // Contacts were wiped and the sync marker reset — on a live companion
        // link, re-pull the full list right away. Previously this happened only
        // by coincidence (the next auto-reconnect, or a stall-watchdog retry of
        // an in-flight fetch, re-requesting with the now-zero marker), so the
        // reload looked random: sometimes instant, sometimes not at all.
        // (If it is just sending them, when it has finished: see END_OF_CONTACTS.)
        this._contactsCleared = this._contactsFetchActive;
        if (this.conn.mode === 'companion' && this._canSend() && !this._contactsFetchActive) {
            this.sendGetContacts().catch(() => {});
        }
    }

    _applyHideSelect(showLoading = false) {
        const hideSelect = document.getElementById('hideSelect');
        if (!hideSelect) return;
        this.windows.displayMs = TimeWindows.msFromSelect(hideSelect.value);
        // The displayed time range changed, so any X-zoom window no longer matches.
        this._chartZoom = null;
        this._updateZoomResetBtns();
        const cutoff = this.windows.displayCutoff();
        this.signalMap?.setDisplayCutoff?.(cutoff);
        this._scheduleChartRender();
        this._renderRepTable();
        this._renderMsgTable();
        this._updateStats();
        // Load (or drop) the downsampled disk overlay for wide / "All" windows,
        // and reclaim RAM promptly if the window shrank below the budget.
        this._refreshWideView(showLoading);
        this.cleanup();
    }

    // Show a blocking "loading…" modal, but only if the work hasn't finished
    // within a short grace period — a fast rebuild shouldn't flash a spinner.
    // Returns a done() to call when the work settles (clears the pending show
    // and hides the modal). No-op unless armed.
    // Overlapping loads share one modal: it hides when the LAST one finishes
    // (each used to hide it on its own, while another was still running).
    _beginLoadingModal() {
        const modal = document.getElementById('loadingModal');
        if (!modal) return () => {};
        this._loadingCount = (this._loadingCount || 0) + 1;
        const timer = setTimeout(() => modal.classList.remove('hidden'), 250);
        let done = false;
        return () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (--this._loadingCount <= 0) { this._loadingCount = 0; modal.classList.add('hidden'); }
        };
    }

    _updateHideSelectOptions() {
        const hideSelect = document.getElementById('hideSelect');
        if (!hideSelect) return;
        let currentValid = false;
        for (const opt of hideSelect.options) {
            // The Display ≤ Auto-remove invariant lives in TimeWindows.
            opt.disabled = !this.windows.allowsDisplay(TimeWindows.msFromSelect(opt.value));
            if (!opt.disabled && hideSelect.value === opt.value) currentValid = true;
        }
        if (!currentValid) {
            hideSelect.value = 'all';
            Store.set('hide', 'all');
            this._applyHideSelect();
        }
    }

    // --- Repeater log table ---

    _renderRepTable() {
        if (!this.repTableBody || this._skipDrawing()) return;
        const key = this.repeaterSortKey;
        const dir = this.repeaterSortDir;
        const cutoff = this.windows.displayCutoff();
        const agg = this._windowAgg();
        const entries = Array.from(this.columns.statsEntries())
            .filter(([id, d]) => this.selection.matchesFilter(id) && (!cutoff || d.lastSeen >= cutoff))
            .map(([id, d]) => [id, this._windowStats(id, d, agg)]);
        this._refreshNoticeStats(agg);

        const repTableScroll = this.repTableBody.closest('.rep-table-scroll');
        const repTableEmpty  = document.getElementById('repTableEmpty');
        const repExpandBar   = document.getElementById('repExpandBar');
        const isEmpty = entries.length === 0;
        if (repTableScroll) repTableScroll.style.display = isEmpty ? 'none' : '';
        if (repExpandBar)   repExpandBar.style.display   = isEmpty ? 'none' : '';
        if (repTableEmpty)  repTableEmpty.classList.toggle('hidden', !isEmpty);
        if (isEmpty) { this.repTableBody.innerHTML = ''; return; }

        entries.sort(([idA, dA], [idB, dB]) => {
            if (key === 'id') {
                // 'direct' sorts first ascending, last descending
                if (idA === 'direct' && idB !== 'direct') return -dir;
                if (idB === 'direct' && idA !== 'direct') return dir;
                return dir * idA.localeCompare(idB);
            }
            const va = dA[key] ?? -Infinity;
            const vb = dB[key] ?? -Infinity;
            return dir * (va - vb);
        });
        const sel = this.selection.col;
        this.repTableBody.innerHTML = entries.map(([repeater, d]) => {
            const mrc = this._signalColor(d.maxRssi,  -70, -130);
            const lrc = this._signalColor(d.lastRssi, -70, -130);
            const msc = this._signalColor(d.maxSnr,   13, -10, 0);
            const lsc = this._signalColor(d.lastSnr,  13, -10, 0);
            const isSel = repeater === sel;
            const rowCls = sel ? (isSel ? 'rl-row-sel' : 'rl-row-dim') : '';
            const cName = this.contacts.nameForCol(repeater);
            const nameTag = cName ? `<span class="rl-name">${this._escHtml(cName)}</span>` : '';
            return `<tr data-col="${this._escHtml(repeater)}"${rowCls ? ` class="${rowCls}"` : ''}>
                <td class="rl-id rl-id-clickable"><span class="rl-dot" style="${this._repDotStyle(repeater)}"></span>${this._escHtml(this.displayId(repeater))}${nameTag}</td>
                <td class="rl-num">${d.count}</td>
                <td class="rl-num" style="color:${msc}">${this._fmtSnr(d.maxSnr)}</td>
                <td class="rl-num" style="color:${lsc}">${this._fmtSnr(d.lastSnr)}</td>
                <td class="rl-num" style="color:${mrc}">${d.maxRssi ?? '—'}</td>
                <td class="rl-num" style="color:${lrc}">${d.lastRssi ?? '—'}</td>
                <td class="rl-time">${this._formatTime(d.lastSeen)}</td>
            </tr>`;
        }).join('');
        // Scroll the selected row into view within the table — but ONLY when the
        // selection actually changed, not on every periodic re-render. Otherwise the
        // table (which re-renders every few seconds as data arrives) keeps yanking
        // the user's scroll back to the selected row. Reset on deselect so picking
        // the same repeater again still scrolls to it.
        if (sel) {
            if (sel !== this._repScrolledSel) {
                const selRow = this.repTableBody.querySelector('tr.rl-row-sel');
                const scroll = this.repTableBody.closest('.rep-table-scroll');
                if (selRow && scroll) {
                    const thead = scroll.querySelector('thead');
                    const headerH = thead ? thead.offsetHeight : 0;
                    const rowTop = selRow.offsetTop;
                    const rowBot = rowTop + selRow.offsetHeight;
                    if (rowTop - headerH < scroll.scrollTop)
                        scroll.scrollTop = rowTop - headerH;
                    else if (rowBot > scroll.scrollTop + scroll.clientHeight)
                        scroll.scrollTop = rowBot - scroll.clientHeight;
                    this._repScrolledSel = sel;
                }
            }
        } else {
            this._repScrolledSel = null;
        }
    }

    // --- Repeater selection ---

    _selectRepeater(col, skipRepaginate = false) {
        this.selection.select(col ?? null);
        this.signalMap?.selectColumn(this.selection.col);
        this._updateMapPins();
        this._scheduleChartRender();
        this._renderRepTable();
        // Selection narrows the packet table to that repeater — repaginate over
        // its hashes so we don't page through mostly-hidden rows. The sync
        // _applyMsgTableSelection below dims/hides the current page for instant
        // feedback; the async reload then re-renders a full narrowed page.
        // skipRepaginate lets a caller (chart-point click → open one packet's
        // detail) own the reload itself, so the two don't race on the same page.
        const reload = skipRepaginate ? null : this._repaginateIfNarrowChanged();
        this._applyMsgTableSelection();   // instant dim/hide feedback on the current page
        // Scroll to the selected column only after any async reload has rebuilt
        // the table, so the scroll uses the final column layout (fixes the
        // "sometimes doesn't scroll" when selecting narrows the table). The
        // scroll forces a layout read, so run it in a rAF OUTSIDE the reload's
        // own microtask chain — reading offsetLeft mid-resolution perturbs the
        // interleaving of a concurrent reload (select→deselect) and can flip
        // which page commits last.
        Promise.resolve(reload).then(
            () => requestAnimationFrame(() => this._scrollSelectedColIntoView()),
            () => {});
        this._updateCornerNotices();
    }

    _noticeStatsHtml(stats) {
        const fSnr = v => v != null && isFinite(v) ? `${v >= 0 ? '+' : ''}${Number.isInteger(v) ? v : Number(v).toFixed(1)}` : '—';
        return `<div>Packets: <b>${stats.count}</b></div>` +
            `<div>RSSI: last <b>${stats.lastRssi ?? '—'}</b>, best <b>${stats.maxRssi ?? '—'}</b> dBm</div>` +
            `<div>SNR: last <b>${fSnr(stats.lastSnr)}</b>, best <b>${fSnr(stats.maxSnr)}</b> dB</div>`;
    }

    // The numbers under "Show more" follow those in Seen Repeaters.
    _refreshNoticeStats(agg) {
        for (const el of document.querySelectorAll('.cn-stats')) {
            const stats = this._colStats(el.dataset.col, agg);
            if (stats) el.innerHTML = this._noticeStatsHtml(stats);
        }
    }

    _updateCornerNotices() {
        const hasFilter = this.selection.filterActive > 0;
        const hasSel    = !!this.selection.col;

        const buildExtra = (col, showMore, noticePrefix) => {
            // No single resolved repeater (e.g. a filter term matching several) ⇒
            // there are no per-repeater stats to show, so render nothing rather
            // than a "Show more" checkbox that reveals nothing.
            if (!col) return '';
            const stats = col ? this._colStats(col) : null;
            const contacts = col && col !== 'direct' ? this.contacts.byPrefix(col) : [];
            const contactsWithName = contacts.filter(c => c.name);
            const mapBtns = col ? this.contacts.gpsFor(col) : [];
            const checkId = `${noticePrefix}ShowMore`;
            let mapHtml = '';
            // Only when the repeater's GPS location is known: a "Show on map"
            // button that scrolls to the 3D map and turns the camera toward it
            // (same as the eye in the map infobox). Keeping it on the map is done
            // via the pushpin in the map infobox.
            if (mapBtns.length) {
                const allPubkeys = mapBtns.map(c => c.pubKeyFullHex).join('|');
                mapHtml += `<div class="cn-map-btns"><button class="cn-map-btn" data-pubkeys="${this._escHtml(allPubkeys)}">📍 Show on map</button></div>`;
            }
            // No stats at all → no "Show more" checkbox (it would reveal nothing);
            // the map button row still renders when the repeater has GPS contacts.
            const showMoreHtml = stats
                ? `<label class="cn-showmore-label"><input type="checkbox" id="${checkId}"${showMore ? ' checked' : ''}> Show more</label>`
                : '';
            if (!showMoreHtml && !mapHtml) return '';
            let html = `<div class="cn-showmore-row">${showMoreHtml}${mapHtml}</div>`;
            if (showMore && stats) {
                html += `<div class="cn-stats" data-col="${this._escHtml(col)}"></div>`;   // (see _refreshNoticeStats)
                if (col && col !== 'direct') {
                    if (contactsWithName.length === 0) {
                        html += `<div class="cn-contact-note">Name not available <span class="help-icon" data-help="contact-unknown">?</span></div>`;
                    } else if (mapBtns.length === 0) {
                        html += `<div class="cn-contact-note">Position not available <span class="help-icon" data-help="contact-no-gps">?</span></div>`;
                    }
                }
            }
            return html;
        };

        // (A button written anew while it is being pressed gets no click: only when something has changed.)
        const showExtra = (noticePrefix, col, showMore) => {
            const extra = document.getElementById(`${noticePrefix}NoticeExtra`);
            const html = buildExtra(col, showMore, noticePrefix);
            if (!extra || this._noticeHtml[noticePrefix] === html) return;
            extra.innerHTML = this._noticeHtml[noticePrefix] = html;
            const checkEl = document.getElementById(`${noticePrefix}ShowMore`);
            if (checkEl) {
                checkEl.addEventListener('change', () => {
                    if (noticePrefix === 'sel') this._selShowMore = checkEl.checked;
                    else this._filterShowMore = checkEl.checked;
                    this._updateCornerNotices();
                });
            }
            document.querySelectorAll(`#${noticePrefix}NoticeExtra .cn-map-btn`).forEach(btn => {
                btn.addEventListener('click', () => {
                    const pks = (btn.dataset.pubkeys || '').split('|').filter(Boolean);
                    // Turn the map camera toward the repeater (centroid of its GPS
                    // contacts), then scroll the 3D map into view.
                    const locs = pks.map(pk => this.contacts.get(pk))
                                    .filter(c => c && (c.lat || c.lon));
                    if (locs.length) {
                        const lat = locs.reduce((s, c) => s + c.lat, 0) / locs.length;
                        const lon = locs.reduce((s, c) => s + c.lon, 0) / locs.length;
                        this.signalMap?.faceLatLon(lat, lon);
                    }
                    document.getElementById('mapWrap')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                });
            });
        };

        // --- Filter notice ---
        const filterNotice = document.getElementById('filterNotice');
        if (filterNotice) {
            filterNotice.classList.toggle('hidden', !hasFilter);
            if (hasFilter) {
                document.getElementById('filterNoticeRep').textContent = this.selection.filterTerms.join(', ');
                // With a single match its dot, name and "Show more" stats are
                // meaningful; with several there is no single repeater to detail.
                const exactCol = this._filteredCol();
                const dot = document.getElementById('filterNoticeDot');
                if (dot) {
                    if (exactCol) this._applyDotStyle(dot, exactCol);
                    else { dot.style.background = ''; dot.style.border = ''; }
                    dot.style.display = exactCol ? '' : 'none';
                }
                const nameEl = document.getElementById('filterNoticeName');
                if (nameEl) {
                    const cName = exactCol ? this.contacts.nameForCol(exactCol) : null;
                    nameEl.textContent = cName ? ` ${cName}` : '';
                    nameEl.style.display = cName ? '' : 'none';
                }
                showExtra('filter', exactCol, this._filterShowMore);
            }
        }

        // --- Selection notice (hidden when filter is also active) ---
        const selNotice = document.getElementById('selNotice');
        if (selNotice) {
            selNotice.classList.toggle('hidden', !hasSel || hasFilter);
            if (hasSel && !hasFilter) {
                document.getElementById('selNoticeRep').textContent = this.displayId(this.selection.col);
                const dot = document.getElementById('selNoticeDot');
                this._applyDotStyle(dot, this.selection.col);
                const nameEl = document.getElementById('selNoticeName');
                if (nameEl) {
                    const cName = this.contacts.nameForCol(this.selection.col);
                    nameEl.textContent = cName ? ` ${cName}` : '';
                    nameEl.style.display = cName ? '' : 'none';
                }
                showExtra('sel', this.selection.col, this._selShowMore);
            }
        }
        this._refreshNoticeStats();
    }

    // Dims/hides non-selected repeater columns/rows. Called on every per-packet
    // re-render, so it must NOT scroll — the horizontal scroll-to-selected is a
    // one-off on selection change (see _scrollSelectedColIntoView), not here.
    _applyMsgTableSelection() {
        const sel = this.selection.col;

        // Repeater column headers: dim non-selected
        document.querySelectorAll('#msgTableHead th.msg-col-rep[data-col]').forEach(th => {
            th.classList.toggle('col-dim', !!sel && th.dataset.col !== sel);
            th.classList.toggle('col-sel', !!sel && th.dataset.col === sel);
        });

        // Data cells: dim non-selected repeater columns
        document.querySelectorAll('#msgTableBody td.sig-rssi[data-col], #msgTableBody td.sig-snr[data-col]').forEach(td => {
            td.classList.toggle('col-dim', !!sel && td.dataset.col !== sel);
        });

        // Rows: hide if selected repeater has no data for that packet
        document.querySelectorAll('#msgTableBody tr[id^="row-"]').forEach(tr => {
            if (!sel) { tr.style.display = ''; return; }
            const hash = tr.id.slice(4);
            const data = this.table.rowData(hash);
            tr.style.display = data?.repeaters.has(sel) ? '' : 'none';
        });
        // Keep detail rows in sync with their parent row
        document.querySelectorAll('#msgTableBody tr.detail-row').forEach(tr => {
            const prev = tr.previousElementSibling;
            if (prev) tr.style.display = prev.style.display;
        });

    }

    // Bring the selected repeater's column into horizontal view. Must run on the
    // FINAL table DOM: a selection that changes the narrow key triggers an async
    // _loadTablePage reload which rebuilds the header (column widths/offsets can
    // shift), so callers scroll only AFTER that reload settles — otherwise the
    // scroll targets the stale layout and lands in the wrong place (or nowhere).
    _scrollSelectedColIntoView() {
        const sel = this.selection.col;
        if (!sel) return;
        const th = document.querySelector(`#msgTableHead th.msg-col-rep[data-col="${CSS.escape(sel)}"]`);
        const scroll = this.msgTableHead?.closest('.msg-table-scroll');
        if (!th || !scroll) return;
        const colLeft  = th.offsetLeft;
        const colRight = colLeft + th.offsetWidth;
        const firstColW = scroll.querySelector('th')?.offsetWidth ?? 0;
        if (colLeft - firstColW < scroll.scrollLeft)
            scroll.scrollLeft = colLeft - firstColW;
        else if (colRight > scroll.scrollLeft + scroll.clientWidth)
            scroll.scrollLeft = colRight - scroll.clientWidth;
    }

    // --- Signal color ---

    _signalColor(value, greenVal, redVal, yellowVal) {
        if (value == null) return 'inherit';
        const pivot = yellowVal !== undefined ? yellowVal : (greenVal + redVal) / 2;
        let t;
        if (value >= pivot) {
            t = 0.5 * Math.max(0, Math.min(1, (greenVal - value) / (greenVal - pivot)));
        } else {
            t = 0.5 + 0.5 * Math.max(0, Math.min(1, (pivot - value) / (pivot - redVal)));
        }
        // Lightness is theme-aware: 38% reads well on white, but the red/orange/
        // olive end is muddy on the dark navy panels — lift it to ~58% there so
        // the SNR/RSSI values in Seen Repeaters (and the packet cells) stay legible.
        const dark = !document.documentElement.classList.contains('light-theme');
        return `hsl(${120 * (1 - t)}, ${dark ? 80 : 85}%, ${dark ? 58 : 38}%)`;
    }

    // --- Sound ---

    _playRxSound(snr, isNewHash = false, retried = false) {
        const mode = this.soundSelect?.value ?? 'off';
        // 'disconnect' = alarm on drop only, no per-packet beep (see _playDisconnectAlarm).
        if (mode === 'off' || mode === 'disconnect') return;
        const ctx = this._audioContext();
        // Only schedule when the context is actually RUNNING — not merely when the
        // page is visible. Backgrounding doesn't suspend audio right away, so beeps
        // keep playing for a while (which is fine); gating on document.hidden would
        // kill those needlessly. Once the OS suspends the context its clock
        // (currentTime) freezes, so a beep scheduled then would fire the instant it
        // resumes — and all the ones queued while suspended would blast at once on
        // return. So while it isn't running, ask it to resume for next time and skip
        // this beep. (Only sound is gated; capture is unaffected.)
        if (ctx.state !== 'running') {
            if (this._audioStuck(false) && !retried) this._playRxSound(snr, isNewHash, true);
            return;
        }
        const now = ctx.currentTime;

        // Deep sleep (Doze) can stall the audio renderer while state still
        // says 'running': currentTime freezes, every beep lands on the same
        // frozen instant, and waking unleashes them as one chord. The state
        // check above never sees this, so ALSO watch the clock itself: keep an
        // anchor at the last moment currentTime advanced, and once it has
        // stood still for >2 s of wall time, drop beeps exactly like the
        // suspended-state skip (and remember the stall for _muteAudioBurst).
        const wall = performance.now();
        if (!this._audioAnchor || now > this._audioAnchor.audio + 0.05) {
            this._audioAnchor = { audio: now, wall };   // clock is moving
        } else if (wall - this._audioAnchor.wall > 2000) {
            this._audioStalled = true;
            if (this._audioStuck(true) && !retried) this._playRxSound(snr, isNewHash, true);
            return;
        }
        this._audioStuckSince = 0;   // playing normally again
        this._audioCtxRan = true;

        // Master gain — the mute point for _muteAudioBurst (the disconnect
        // alarm bypasses it on purpose; it must never be swallowed).
        if (!this._audioMaster) {
            this._audioMaster = ctx.createGain();
            this._audioMaster.connect(ctx.destination);
        }
        const baseFreq = 700;

        // Ring-out length grows with the chosen mode (short / medium / long).
        const ring = mode === 'long' ? 0.8 : mode === 'medium' ? 0.5 : 0.3;

        // A lowpass tames only the very top so it stays a bell, not a harsh
        // tick — set high so the upper partials ring through and give the sound
        // its clear, crystalline "glockenspiel" shimmer. (Tuned in sound-lab.html.)
        const out = ctx.createBiquadFilter();
        out.type = 'lowpass';
        out.frequency.value = 10700;
        out.Q.value = 0.3;
        out.connect(this._audioMaster);

        // One struck bell note: fundamental + octave + a touch of detuned high
        // shimmer (4.01×) over a sub-octave (0.5×) for body. Very fast attack
        // gives a clear "ping"; partials ring out together (low decayFactor) so
        // the shimmer lingers, which reads as crystalline rather than dull.
        const bell = (freq, start, dur, vol) => {
            const t = now + start;
            const partials = [[1, 1.0], [2, 0.5], [4.01, 0.13], [0.5, 0.38]];
            for (const [mult, amp] of partials) {
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = 'sine';
                osc.frequency.value = freq * mult;
                osc.connect(gain);
                gain.connect(out);
                const peak = vol * amp * 0.085;
                const pdur = dur / (1 + (mult - 1) * 0.05);   // upper partials ring almost as long
                gain.gain.setValueAtTime(0.0001, t);
                gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + 0.001);
                gain.gain.exponentialRampToValueAtTime(0.0001, t + pdur);
                osc.start(t);
                osc.stop(t + pdur + 0.05);
            }
        };

        // Reference "knock": a woodblock-ish triangle tick with a fast
        // percussive decay — deliberately a different voice from the
        // sine-partial bell, so the ear separates "new packet" from "another
        // reception of it". The 2.76× inharmonic overtone is what makes it
        // knock rather than ring.
        const knock = (start, vol) => {
            const t = now + start;
            // Percussive attack, but a marimba-like ring-out that scales with
            // the chosen mode — long enough to work as the audible anchor for
            // the SNR notes that follow. The inharmonic overtone dies much
            // faster than the fundamental, so it keeps the woody "knock" onset
            // without turning the tail metallic.
            const dur = 0.25 + ring * 0.4;
            for (const [mult, amp, decay] of [[1, 1.0, dur], [2.76, 0.3, dur * 0.3]]) {
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = 'triangle';
                osc.frequency.value = baseFreq * mult;
                osc.connect(gain);
                gain.connect(out);
                const peak = vol * amp * 0.12;
                gain.gain.setValueAtTime(0.0001, t);
                gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + 0.002);
                gain.gain.exponentialRampToValueAtTime(0.0001, t + decay);
                osc.start(t);
                osc.stop(t + decay + 0.05);
            }
        };

        // The knock marks a NEW packet hash only; every reception then plays
        // its SNR-pitched bell (SNR 0 dB = base pitch; ±10 dB = ±1 octave).
        // So one packet heard via five repeaters sounds as: one knock, five
        // pitched notes — the old behavior replayed the reference note every
        // time, which drowned multi-path arrivals in identical dings.
        const onset = ring * 0.18;
        if (isNewHash) knock(0, 0.9);
        bell(baseFreq * Math.pow(2, (snr ?? 0) / 10), isNewHash ? onset : 0, ring, 1.0);
    }

    // The shared AudioContext, created on first use.
    _audioContext() {
        if (!this.audioCtx) { this.audioCtx = new AudioContext(); this._audioCtxRan = false; }
        return this.audioCtx;
    }

    // Called when a beep can't play (context not running, or its clock
    // frozen). In the background that's the OS suspending audio (Doze etc.):
    // ask for a resume and skip the beep — scheduling onto the frozen clock
    // would burst out on wake. In the FOREGROUND, though, Android can leave
    // the context stuck for good (audio output re-routed, audio focus lost,
    // after a long Doze): state says 'running' yet currentTime never moves,
    // resume() is a no-op on a running context, and every later beep — and
    // the disconnect alarm — was dropped until the app restarted. So when
    // visible, discard it and report true: the caller retries once on a fresh
    // context (closing the old one also drops any beeps queued on its frozen
    // clock, so they can't burst out later).
    //
    // `frozen`: state 'running' but the clock stopped (the stuck case proper).
    // Otherwise the context is merely suspended — normal for a moment after
    // returning to the app, while resume() is still under way — so it is
    // replaced only if it stays suspended for over 3 s in the foreground.
    // In the background nothing is replaced (resume() only).
    _audioStuck(frozen) {
        const ctx = this.audioCtx;
        if (!ctx) return false;
        ctx.resume?.()?.catch?.(() => {});
        // Only a context that has played before is replaced: a fresh one may
        // still be starting up, or be held by the browser's autoplay policy
        // until a tap — replacing it would just churn new contexts.
        if (document.hidden || !this._audioCtxRan) { this._audioStuckSince = 0; return false; }
        const now = performance.now();
        if (!this._audioStuckSince) this._audioStuckSince = now;
        if (frozen || now - this._audioStuckSince > 3000) { this._dropAudioContext(); return true; }
        return false;
    }

    _dropAudioContext() {
        try { this.audioCtx?.close?.()?.catch?.(() => {}); } catch (_) {}
        this.audioCtx = null;
        this._audioMaster = null;
        this._audioAnchor = null;
        this._audioStalled = false;
        this._audioStuckSince = 0;
    }

    // Belt to the stall detector's braces: when a stall WAS detected (some
    // beeps may have piled onto the frozen clock before the detector engaged),
    // mute the RX-sound master for the first 2 s after the renderer wakes, so
    // whatever queued rings out silently. Called on visibilitychange→visible,
    // before the context resume. The disconnect alarm bypasses the master and
    // is unaffected.
    _muteAudioBurst() {
        if (!this._audioStalled) return;
        this._audioStalled = false;
        const ctx = this.audioCtx, master = this._audioMaster;
        if (!ctx || !master) return;
        // currentTime is still the frozen instant here — everything queued
        // starts at (and rings out shortly after) that same instant.
        const t = ctx.currentTime;
        master.gain.cancelScheduledValues(0);
        master.gain.setValueAtTime(0, t);
        master.gain.setValueAtTime(1, t + 2);
    }

    // An interrupted two-tone alarm (880-440-880-440-880-440 Hz) for the
    // unexpected-disconnect alert. Only plays when sound alerts are enabled.
    _playDisconnectAlarm() {
        const mode = this.soundSelect?.value ?? 'off';
        if (mode === 'off') return;
        try {
            // The alarm must not be swallowed by a context the RX beeps already
            // found stuck — start from a fresh one then (see _audioStuck).
            if (this._audioStuckSince) this._dropAudioContext();
            const ctx = this._audioContext();
            if (ctx.state === 'suspended') ctx.resume().catch(() => {});
            const now = ctx.currentTime;
            const freqs = [880, 440, 880, 440, 880, 440];
            const dur = 0.16, gap = 0.08;   // gap between tones → "interrupted"
            freqs.forEach((f, i) => {
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = 'square';
                osc.frequency.value = f;
                osc.connect(gain);
                gain.connect(ctx.destination);
                const start = now + i * (dur + gap);
                gain.gain.setValueAtTime(0.0001, start);
                gain.gain.exponentialRampToValueAtTime(0.13, start + 0.01);
                gain.gain.setValueAtTime(0.13, start + dur - 0.02);
                gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
                osc.start(start);
                osc.stop(start + dur + 0.01);
            });
        } catch (e) { console.warn('Alarm sound failed:', e); }
    }

    _showDisconnectAlarm() {
        this._setAlarmText('Device disconnected',
            'The connection to your MeshCore device was lost unexpectedly. Data collection has stopped.');
        document.getElementById('disconnectAlarm')?.classList.remove('hidden');
    }

    _setAlarmText(title, msg) {
        const t = document.querySelector('#disconnectAlarm .disconnect-alarm-title');
        const m = document.querySelector('#disconnectAlarm .disconnect-alarm-msg');
        if (t) t.textContent = title;
        if (m) m.textContent = msg;
    }

    _hideDisconnectAlarm() {
        document.getElementById('disconnectAlarm')?.classList.add('hidden');
    }

    // While auto-reconnect runs, poll Android's bond state: if it enters
    // BONDING (11) the OS is actively pairing — i.e. the device asked to
    // re-pair and a PIN dialog is up (or waiting for the screen to unlock).
    // Surface that clearly instead of the silent "Reconnecting…" spin, because
    // some devices (seen on nRF52 / TapTap firmware) demand a fresh pairing on
    // every reconnect and the user must unlock and type the PIN. No-op unless
    // the native bond-state bridge is present.
    _startPairingWatch() {
        if (typeof window.AndroidBle?.bondState !== 'function' || !this._lastConnectedId) return;
        this._stopPairingWatch();
        this._pairingWatchTimer = setInterval(() => {
            // Connected — done. (Not `this.device`: that is set as soon as an
            // attempt starts, which ended the watch before it could ever see
            // the bonding that attempt triggers.)
            if (this.conn.established) { this._stopPairingWatch(); return; }
            let bond = -1;
            try { bond = window.AndroidBle.bondState(this._lastConnectedId); } catch (_) {}
            if (bond === 11) {   // BOND_BONDING
                this.updateStatus('Pairing…', 'connecting');
                this._setAlarmText('Pairing required',
                    'Your MeshCore device is asking to pair again. Unlock the screen — a PIN '
                    + 'dialog should appear — and enter the pairing PIN to reconnect. (Some '
                    + 'devices re-pair on every reconnect; that is a device/firmware trait, '
                    + 'not an app setting.)');
                document.getElementById('disconnectAlarm')?.classList.remove('hidden');
            }
        }, 2000);
    }

    _stopPairingWatch() {
        clearInterval(this._pairingWatchTimer);
        this._pairingWatchTimer = null;
    }

    // Whether a silent (no user gesture) reconnect is even possible here, which
    // is what gates the Auto-reconnect toggle. The native Android app can always
    // reconnect quietly (saved BLE address, USB permission, or a WiFi socket).
    // In a plain browser it needs an API that hands back an already-authorised
    // device without a picker: Web Bluetooth getDevices() or Web Serial.
    //
    // The catch: mobile Chrome *exposes* getDevices() but it returns nothing
    // usable, so every BLE connection still forces the system picker — feature
    // detection alone can't tell that apart. So on a mobile browser we treat a
    // silent reconnect as impossible and hide the toggle (the native app is
    // unaffected — it returns early above).
    //
    // With an id: whether it is possible for that saved device. In a desktop
    // Chrome that is so for USB, but for Bluetooth only with getDevices(),
    // which is still experimental and off by default.
    _canAutoReconnect(id = null) {
        if (window.__MESHCORE_NATIVE__) return true;
        const ua = navigator.userAgent || '';
        const mobileWeb = navigator.userAgentData?.mobile === true
            || /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
        if (mobileWeb) return false;
        const kind = id && this.getSavedDevices().find(d => d.id === id)?.transport;
        if (kind !== 'serial' && navigator.bluetooth?.getDevices) return true;
        if (kind !== 'ble' && navigator.serial) return true;
        return false;
    }

    // Auto-reconnect: after an unexpected drop, retry the last device a few times
    // with backoff (reusing quickConnect, which handles every transport). Falls
    // back to the disconnect alarm if it can't get back. Only the zero-friction
    // paths (BLE getDevices / saved serial / WiFi) work without a user gesture.

    // No (further) attempt to reconnect: the user has to do something.
    _giveUpReconnect() {
        this._cancelAutoReconnect();
        this.updateStatus('Disconnected', 'disconnected');
        this._playDisconnectAlarm();
        this._showDisconnectAlarm();
        this._stopCaptureServiceIfIdle();
    }

    // Try to reconnect now, if we want to be connected but aren't. Called when
    // Bluetooth is turned on (e.g. airplane mode off), when something is plugged
    // into the phone, and when the page returns to the foreground: a session that
    // dropped meanwhile shouldn't wait for the next try, or may have given up.
    // Guards: only with auto-reconnect on, only after a surprise drop (not a
    // manual disconnect), and not while already connected.
    _maybeReconnect() {
        // A cycle already running may be waiting up to a minute for its next
        // try (keepGoing) — try right away instead.
        if (this.reconnect.active) { this.reconnect.kick(); return; }
        if (!this._autoReconnect || !this.conn.lastDropWasSurprise) return;
        if (this.device || this.serialPort) return;
        if (!this._lastConnectedId || !this._canAutoReconnect(this._lastConnectedId)) return;
        this.reconnect.start();
        this._startPairingWatch();
    }

    // A reconnect attempt timed out half-open (typically a connectGatt that
    // never calls back while the phone dozes). Close the pending transport and
    // settle to the disconnected state through the normal path — mid-reconnect
    // that raises no alarm (see ConnectionState.drop) — so the next attempt
    // starts clean instead of colliding with the stale handle.
    // A slow reconnect that is still alive — must not be aborted: the phone is
    // bonding (the user may be unlocking the screen to type the pairing PIN),
    // or the GATT link is up and service discovery / setup is running.
    _attemptProgressing() {
        let bonding = false;
        try { bonding = window.AndroidBle?.bondState?.(this._lastConnectedId) === 11; } catch (_) {}   // BOND_BONDING
        return bonding || !!this.device?.gatt?.connected;
    }

    _abortHungAttempt() {
        if (this.conn.established) return;
        try { if (this.device?.gatt) this.device.gatt.disconnect(); } catch (_) {}
        if (this.device || this.serialPort) this.onDisconnected();
    }

    // The try/backoff/give-up cycle itself lives in this.reconnect
    // (ReconnectController — see connection-state.js); this is the one-line
    // cancel every manual connect path calls (a user-initiated attempt
    // supersedes the automatic cycle).
    _cancelAutoReconnect() { this.reconnect.cancel(); this._stopPairingWatch(); }

    // --- BLE Device Battery ---

    _updateBleBatteryVoltage(milliVolts) {
        if (!this.batteryEl || !this.device) return;
        if (!milliVolts) { this.batteryEl.classList.add('hidden'); return; }   // the board can't measure it
        // LiPo: 3000 mV = 0%, 4200 mV = 100%
        const pct = Math.round(Math.min(100, Math.max(0, (milliVolts - 3000) / 1200 * 100)));
        this.batteryEl.innerHTML = `<span class="hstat-label">Bat </span><span class="batt-icon">🔋</span>${pct}%`;
        this.batteryEl.classList.remove('hidden', 'battery-low');
        if (pct <= 20) this.batteryEl.classList.add('battery-low');
    }

    // The radio's own count of receptions it dropped for a failed CRC (since
    // its boot) — a rough gauge of interference, collisions and too-weak
    // receptions at this spot; only CRC-clean packets ever reach the app.
    // Shown raw next to the battery (the slot the static storage number used
    // to occupy) to see how useful it is in practice. Polled with the battery.
    // One device-measured noise-floor sample for the RSSI chart's dashed
    // line. RAM-only (lost on reload — it's live context, not capture data);
    // pruned to the retention window, capped at 48 h.
    _noteNoiseFloor(nf) {
        if (!(nf <= -20 && nf >= -165)) return;   // implausible / unsupported firmware
        const now = Date.now();
        this._noiseSamples.push({ t: now, nf });
        const keep = Math.min(isFinite(this.windows.retentionMs) ? this.windows.retentionMs : Infinity, 48 * 3600e3);
        const cutoff = now - keep;
        if (this._noiseSamples[0].t < cutoff) {
            this._noiseSamples = this._noiseSamples.filter(s => s.t >= cutoff);
        }
    }

    // --- Wake Lock ---

    async acquireWakeLock() {
        if ('wakeLock' in navigator) {
            try {
                this.wakeLock = await navigator.wakeLock.request('screen');
                this.wakeLock.addEventListener('release', () => { this.wakeLock = null; });
            } catch (e) { /* denied — battery saver etc. */ }
        }
        window.AndroidScreen?.keepOn?.(true);
    }

    releaseWakeLock() {
        if (this.wakeLock) { this.wakeLock.release(); this.wakeLock = null; }
        window.AndroidScreen?.keepOn?.(false);
    }

    // --- Stats & status ---

    // Does memory hold everything from the Display window? It doesn't with
    // Display = "All", nor for some time after Display was set to more than an
    // hour (the RAM budget).
    _ramHasDisplay() {
        const cutoff = this.windows.displayCutoff();
        return !this.model.opened || (cutoff > 0 && cutoff >= this._ramSince);
    }

    _updateStats() {
        this._updateExportBtn();
        const displayCutoff = this.windows.displayCutoff();
        // "Active" = unique packets in the Display window. If memory doesn't have
        // them all, take the table's count, which comes from disk. (There, a
        // finite Auto-remove goes on after Stop; the views keep what they show.)
        const inMemory = Array.from(this.model.recentValues()).filter(d => d.lastSeen >= displayCutoff).length;
        this.activeHashesEl.textContent = this._ramHasDisplay() ? inMemory : Math.max(inMemory, this.table.hashCount);
        this.totalRxEl.textContent = this.totalRxCount;
        const visibleRepeaters = displayCutoff
            ? Array.from(this.columns.statsEntries())
                .filter(([id, d]) => d.lastSeen >= displayCutoff && this.selection.matchesFilter(id)).length
            : (this.selection.filterActive
                ? this.columns.list.filter(c => this.selection.matchesFilter(c)).length
                : this.columns.count);
        this.totalRepeatersEl.textContent = visibleRepeaters;
        if (this.packetRateEl) {
            const now = Date.now();
            this._rxTimestamps = this._rxTimestamps.filter(t => t > now - 120000);
            const count = this._rxTimestamps.filter(t => t > now - 60000).length;
            this.packetRateEl.textContent = (this.device || count > 0) ? String(count) : '—';
        }
    }

    _rowMatchesFilter(data, filter) {
        if ((data.type || '').toLowerCase().includes(filter)) return true;
        if (this._abbreviateType(data.type).toLowerCase().includes(filter)) return true;
        for (const col of data.repeaters.keys()) {
            // Match the short ID label AND the repeater's synced contact name.
            if (this.displayId(col).toLowerCase().includes(filter)) return true;
            const cName = this.contacts.nameForCol(col);
            if (cName && cName.toLowerCase().includes(filter)) return true;
        }
        const m = data.meta;
        if (m?.text?.toLowerCase().includes(filter)) return true;
        if (m?.sender?.toLowerCase().includes(filter)) return true;
        if (m?.name?.toLowerCase().includes(filter)) return true;
        // An advert's own node name, resolved from the contact list (this is what
        // the expanded packet detail shows).
        if (m?.pubKeyFull) {
            const cn = this.contacts.get(m.pubKeyFull)?.name;
            if (cn && cn.toLowerCase().includes(filter)) return true;
        }
        // Raw bytes too, so a hex substring from the packet can be searched.
        if (data.rawHex?.toLowerCase().includes(filter)) return true;
        return false;
    }


    // Visible points come from the incrementally maintained bucket cache
    // (charts.renderPoints(), see ChartCache.derive) — live packets are already
    // folded in, so there is no separate tail. Pre-ready the cache is empty and
    // the cutoff-filtered live RAM points serve directly — same path, no branch.
    _visibleChartPoints() {
        const cutoff = this.windows.displayCutoff();
        const cached = this.charts.renderPoints();
        let pts = cached.length ? cached : this.chartPoints;
        // The bucket cache is pruned only opportunistically (at array rebuilds),
        // so enforce the Display cutoff at read time for both sources.
        if (cutoff) pts = pts.filter(p => p.time >= cutoff);
        return this.selection.filterActive ? pts.filter(p => this.selection.matchesFilter(p.col)) : pts;
    }

    _visibleSentSnrPts() {
        // Sent points are few, so the disk layer plus a plain live tail (points
        // the layer doesn't have) suffices. While zoomed, clamp the tail to the
        // zoom window so out-of-window stars don't skew the Y bounds.
        const cutoff = this.windows.displayCutoff();
        const z = this._chartZoom;
        const tail = this._sentSnrHistory.filter(p =>
            !this.charts.hasSent(p) &&
            (!cutoff || p.time >= cutoff) &&
            (!z || (p.time >= z.tMin && p.time <= z.tMax)));
        const layer = this.charts.sentPoints();
        let pts = tail.length ? layer.concat(tail) : layer;
        if (cutoff) pts = pts.filter(p => p.time >= cutoff);
        if (z) pts = pts.filter(p => p.time >= z.tMin && p.time <= z.tMax);
        return this.selection.filterActive ? pts.filter(p => this.selection.matchesFilter(p.col)) : pts;
    }

    // `byItself`: the user hasn't changed it, but what it stands for has (see
    // SelectionModel).
    _applyRepFilter(byItself = false) {
        this._filterApplied = this.selection.filterKey;
        this._filterMoved = false;
        // (A selected repeater that it doesn't take any more would leave the table empty.)
        if (byItself && this.selection.col && !this.selection.matchesFilter(this.selection.col)) this._selectRepeater(null);
        // A repeater filter and a single-repeater selection are competing
        // narrowings, and selection silently wins in the narrowing while its
        // own notice is hidden under a filter — so a stale selection under a new
        // filter paged the wrong repeater with no visible cue. Applying a filter
        // clears the selection so the filter is the sole narrowing.
        // setFilterTerms already cleared the selection if a filter was applied
        // over one (the precedence rule lives in SelectionModel) — here we just
        // propagate that clearing to the map view.
        if (!byItself && this.selection.filterActive && this.signalMap && this.selection.col === null) {
            this.signalMap.selectColumn(null);
        }
        // Repaginate the packet table when the filter changed: pages are then
        // drawn from the narrowed hash index, so no pages of entirely hidden
        // rows. Async — the immediate render below narrows the current page's
        // rows in the meantime.
        if (byItself) { this._loadTablePage(this.table.nextPage, true); this._redrawTables(); }
        else { this._repaginateIfNarrowChanged(); this._renderRepTable(); this._renderMsgTable(); }
        // Filtering changes how many repeater columns are shown, so the table
        // width changes too — re-check overflow (allowing a return to full type
        // names) once the new layout has been laid out.
        requestAnimationFrame(() => this._checkTableOverflow(true));
        this._scheduleChartRender();
        this._updateStats();
        this.signalMap?.setFilterFn(
            this.selection.filterActive ? col => this.selection.matchesFilter(col) : null
        );
        this._updateMapPins();
        this._updateCornerNotices();
    }

    // Called by the Android app once the CSV it was handed has been written.
    // Packets received while the dialog was open stay counted as unsaved.
    _onNativeExportSaved() {
        const n = this._nativeExportUnsaved;
        this._nativeExportUnsaved = null;
        if (n != null) this._unsavedRxCount = Math.max(0, this._unsavedRxCount - n);
    }

    _updateExportBtn() {
        if (!this.exportCsvBtn) return;
        this.exportCsvBtn.disabled = !!this._importing || !!this._exporting || !this._canExport();
        this._exportTitle ??= this.exportCsvBtn.title;
        this.exportCsvBtn.title = this._importing ? 'Available when the import has finished' : this._exportTitle;
    }

    _canExport() { return this.model.ready || this.model.recentSize > 0 || this.model.stuck; }

    async _exportCsv() {
        if (this._importing || this._exporting || !this._canExport()) return;
        this._exporting = true;

        // Building the CSV for a big capture (reading every observation off
        // disk, then serialising) can take several seconds before the save
        // dialog even appears — flip the button to "Exporting…" so the click
        // doesn't feel dead. Yield once so the new label actually paints before
        // the synchronous build blocks the main thread. try/finally restores it
        // across every exit (SAF picker, save-picker, cancel, fallback, throw).
        const btn = this.exportCsvBtn;
        const prevText = btn?.textContent;
        if (btn) btn.textContent = 'Exporting…';
        this._updateExportBtn();
        this._setExportPreparing(true);
        await new Promise(r => setTimeout(r, 0));
        try {
            await this._buildAndSaveCsv();
        } finally {
            this._setExportPreparing(false);
            this._exporting = false;
            if (btn) btn.textContent = prevText;
            this._updateExportBtn();
        }
    }

    // While the export is being built (until its save dialog / download is
    // handed off), Import is disabled: an import then would change the data
    // under the export. Cleared just before the dialog opens, whatever the
    // outcome of the dialog.
    _setExportPreparing(on) {
        if (this._exportPreparing === on) return;
        this._exportPreparing = on;
        const importBtn = document.getElementById('importCsvBtn');
        if (importBtn && !this._importing) importBtn.disabled = on;
        this._updateClearBtn();
    }

    // No "Clear data" while a capture is being loaded, imported or exported: what
    // is on its way would come back, and the file would lack the names.
    _cantClear() { return !!(this._loading || this._importing || this._exportPreparing); }

    _updateClearBtn() {
        const btn = document.getElementById('clearDataBtn');
        if (!btn) return;
        btn.disabled = this._cantClear();
        this._clearTitle ??= btn.title;
        btn.title = btn.disabled ? 'Available when loading, importing or exporting has finished' : this._clearTitle;
    }

    // Everything captured, for an export: from disk or, while that can't be read,
    // what memory still holds (all = false). `hashes` has the type/meta, once
    // per hash.
    async _gatherCapture() {
        await this.model.flush();     // (which may find out that the disk is full)
        const unwritten = await this.model.unwritten();
        const sentRow = r => ({ time: r.time, snr: r.snr, col: r.rawId, label: r.label, lat: r.lat, lon: r.lon });
        let obs = [], hashes = new Map(), sent = [], all = this.model.ready;
        // What couldn't be written to disk (by now that may have worked).
        const addUnwritten = () => {
            if (!unwritten.obs.length && !unwritten.sent.length) return;
            const obsKey = o => `${o.hash}|${o.rawId}|${o.time}`, sentKey = CaptureModel.sentKey;
            const have = new Set(obs.map(obsKey)), haveSent = new Set(sent.map(sentKey));
            for (const o of unwritten.obs) if (!have.has(obsKey(o))) obs.push(o);
            for (const r of unwritten.sent.map(sentRow)) if (!haveSent.has(sentKey(r))) sent.push(r);
        };
        if (all) try {
            const read = { obs: [], hashes: new Map(), sent: [] };
            await Promise.all([    // at the same time, so that nothing gets deleted in between
                this.model.eachObs(-Infinity, Infinity, r => { read.obs.push(r); }),
                this.model.eachSent(-Infinity, Infinity, r => { read.sent.push(sentRow(r)); }),
                this.model.eachHash(-Infinity, h => { read.hashes.set(h.hash, h); }),
            ]);
            ({ obs, hashes, sent } = read);
            addUnwritten();
            all = this.model.ready;
        } catch (e) { all = false; }  // closed by the browser in the middle
        if (!all) {
            obs = []; hashes = new Map(); sent = [...this._sentSnrHistory];
            for (const [hash, d] of this.model.recentEntries()) {
                hashes.set(hash, d);
                for (const r of d.repeaters.values()) obs.push({ ...r, hash, rawHex: r.rawHex || d.rawHex });
            }
            addUnwritten();
        }
        for (const h of unwritten.hashes) if (!hashes.has(h.hash)) hashes.set(h.hash, h);
        return { obs, hashes, sent, all: all || !this.model.opened };
    }

    async _buildAndSaveCsv() {
        this._gathering = this._gatherCapture();   // (see _onStorageQuota)
        const capture = await this._gathering.finally(() => { this._gathering = null; });
        if (!capture.all && !confirm('The saved packets can\'t be read at the moment, most likely because the storage of this device is full.\n\n'
            + 'Export only the latest ones, which are still in memory?')) return;

        const msgFilter = this._msgFilter.toLowerCase().trim();
        // An export narrowed by the message or repeater filter leaves the rest of
        // the capture unsaved — it must not disarm the "unsaved packets" guard.
        // Nor must one made while the database can't be read.
        const filteredExport = !!msgFilter || this.selection.filterActive || !capture.all;

        // One row per (hash, repeater) observation, sorted chronologically. Each
        // carries its own rawHex (per-path).
        const allRows = [];
        for (const o of capture.obs) {
            const col = this._resolveColReadonly(o.rawId);
            const hm = capture.hashes.get(o.hash) ?? {};
            const data = { type: hm.type, meta: hm.meta, firstSeen: hm.firstSeen,
                           rawHex: o.rawHex, repeaters: new Map([[col, o]]) };
            if (msgFilter && !this._rowMatchesFilter(data, msgFilter)) continue;
            if (this.selection.filterActive && !this.selection.matchesFilter(col)) continue;
            allRows.push({ hash: o.hash, data, col, rep: o });
        }
        allRows.sort((a, b) => (a.rep.time ?? 0) - (b.rep.time ?? 0));

        // Embed contacts that appear in the exported data as comment lines before the header
        const exportedCols = new Set(allRows.map(r => r.col));
        const contactsToExport = new Map();
        for (const col of exportedCols) {
            for (const c of this.contacts.byPrefix(col)) {
                if (!c.name && c.lat === 0 && c.lon === 0) continue;
                contactsToExport.set(c.pubKeyFullHex, c);
            }
        }
        // Map the gathered observations into the flat shape csv.js serialises;
        // numeric/date formatting lives in buildCsv.
        const observations = allRows.map(({ hash, data, rep }) => ({
            time:      rep.time ?? data.firstSeen,
            type:      data.type,
            hash,
            rawId:     rep.rawId,
            snr:       rep.snr,
            remoteSnr: rep.remoteSnr,
            rssi:      rep.rssi,
            rawHex:    rep.rawHex,
            lat:       rep.lat,
            lon:       rep.lon,
            text:      data.meta?.text,
            sender:    data.meta?.sender,
            hopSnr:    Array.isArray(data.meta?.snrs) ? data.meta.snrs : undefined,
        }));

        const csv = buildCsv({
            contacts: [...contactsToExport.values()],
            observations,
            sentRows: !this.selection.filterActive ? capture.sent
                : capture.sent.filter(r => this.selection.matchesFilter(this._resolveColReadonly(r.col))),
        });
        const suggestedName = `meshcore-signal-tester-${new Date().toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '-')}.csv`;

        // Clear the "unsaved packets" guard only once a save actually happens —
        // resetting up front would disarm the beforeunload warning even when the
        // user then cancels the save dialog.
        // The CSV is built: from here on only the dialog is left.
        this._setExportPreparing(false);
        // Android native app: delegate to SAF picker (shows system "Save as"
        // dialog). The native side reports a completed save back through
        // _onNativeExportSaved — only then is the guard disarmed (a cancelled
        // dialog must leave it armed).
        if (window.AndroidFiles?.saveCsvWithPicker) {
            this._nativeExportUnsaved = filteredExport ? null : this._unsavedRxCount;
            window.AndroidFiles.saveCsvWithPicker(suggestedName, csv);
            return;
        }

        if (window.showSaveFilePicker) {
            try {
                const fh = await window.showSaveFilePicker({
                    suggestedName,
                    types: [{ description: 'CSV file', accept: { 'text/csv': ['.csv'] } }],
                });
                const writable = await fh.createWritable();
                await writable.write(csv);
                await writable.close();
                if (!filteredExport) this._unsavedRxCount = 0;
                return;
            } catch (e) {
                if (e.name === 'AbortError') return; // user cancelled — keep the guard armed
            }
        }
        // Fallback for browsers without showSaveFilePicker
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = suggestedName;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        if (!filteredExport) this._unsavedRxCount = 0;
    }

    // Android: CSV files picked for import while the system recreated the
    // activity (the WebView reloaded, so the file <input> never got them) —
    // staged natively, imported here once startup has finished. Called at the
    // end of startup and by the native side after it staged files.
    // Switch Auto-remove to "Never" — for historical data the user just brought
    // in (import, resumed session), which a finite Auto-remove measured on the
    // wall clock would delete within seconds.
    _disableAutoRemove() {
        const ttlSelect = document.getElementById('ttlSelect');
        if (ttlSelect && isFinite(this.windows.retentionMs)) {
            ttlSelect.value = 'Infinity';
            this.windows.retentionMs = Infinity;
            Store.set('ttl', 'Infinity');
            this._updateHideSelectOptions();
            this.signalMap?.setDisplayCutoff?.(this.windows.displayCutoff());
        }
    }

    _takeNativeImports() {
        if (!this._startupDone || !window.AndroidFiles?.takePendingImport) return;
        const files = [];
        for (let i = 0; i < 50; i++) {
            let f = null;
            try { const j = window.AndroidFiles.takePendingImport(); f = j ? JSON.parse(j) : null; } catch (_) {}
            if (!f) break;
            files.push(new File([String(f.text ?? '')], String(f.name || 'import.csv'), { type: 'text/csv' }));
        }
        if (files.length) this._importCsvFiles(files).catch(e => console.error('CSV import failed:', e));
    }

    // Back-compat single-file entry point.
    _importCsv(file) { return this._importCsvFiles([file]); }

    // Import one or more CSV files as a single batch. Every file is read and
    // parsed first, then all their rows are merged, deduped and ingested
    // together — so the user is prompted once and the expensive finalize (disk
    // flush, wide-view rebuild, re-render, camera fit) runs once for the whole
    // selection rather than once per file.
    // Export is disabled for the whole import — reading, parsing and applying
    // (an export mid-import would save a half-imported session).
    async _importCsvFiles(files) {
        files = Array.from(files || []).filter(Boolean);
        if (!files.length || this._cantImport()) return;
        // An export is being built, or another file imported: let it finish first
        // (Android's staged import can arrive at any moment; the Import button is
        // disabled). Two imports at once wouldn't know of each other's packets.
        while (this._exportPreparing || this._importing) await new Promise(r => setTimeout(r, 100));
        this._importing = true;
        this._updateExportBtn();
        this._updateClearBtn();
        const importBtn = document.getElementById('importCsvBtn');
        if (importBtn) { importBtn.textContent = 'Importing…'; importBtn.disabled = true; }
        const prevStatus = this.statusTextEl?.textContent;
        if (this.statusTextEl) this.statusTextEl.textContent = files.length > 1 ? `Importing ${files.length} CSV files…` : 'Importing CSV…';
        // Overlay the yellow "importing" tint without dropping the current
        // connection-state class (which governs child visibility).
        this.statusEl?.classList.add('importing');
        await new Promise(r => setTimeout(r, 0)); // yield to let the browser repaint
        try { await this._importCsvFilesBody(files); }
        finally {
            this._importing = false;
            if (importBtn) { importBtn.textContent = 'Import CSV'; importBtn.disabled = false; }
            this.statusEl?.classList.remove('importing');
            // (it may have changed meanwhile)
            if (this.statusTextEl) this.statusTextEl.textContent = this._lastStatusText ?? prevStatus;
            this._updateExportBtn();
            this._updateClearBtn();
        }
    }

    // While the browser has closed the database, an import couldn't tell what is
    // saved already. (`failed`: it has just tried in vain.)
    _cantImport(failed = false) {
        if (!failed && (!this.model.opened || this.model.ready)) return false;
        alert('Can\'t import now: saved packets can\'t be read at the moment, most likely because the storage of this device is full.');
        return true;
    }

    async _importCsvFilesBody(files) {

        // Read + parse every file up front. Contacts embedded in any file are
        // merged (new keys only, keep existing) — done even for a malformed
        // body, so contacts still import. Files that fail the header check are
        // collected and reported once at the end.
        const parsedFiles = [];
        const contacts = [];
        const badFormat = [];
        const emptyFiles = [];
        let skippedRows = 0;
        for (const file of files) {
            let text;
            try { text = await file.text(); }
            catch { console.warn('Could not read file:', file.name); badFormat.push(`${file.name} (unreadable)`); continue; }

            const parsed = parseCsv(text);
            // An empty file used to be skipped without a word — the user saw
            // "nothing happened". Say so (an Android file picker that reports
            // a wrong size of 0 bytes is a real-world cause).
            if (parsed.error === 'empty') { emptyFiles.push(file.name || 'file'); continue; }

            // (What was known when the file was written: newer than any advert in it.)
            const knownAt = [...parsed.rows, ...parsed.sentRows].reduce((m, r) => Math.max(m, r.time), 0);
            for (const c of parsed.contacts) contacts.push({ name: c.name, type: null, lat: c.lat, lon: c.lon, lastAdvert: 0, lastmod: 0, knownAt, pubKeyFullHex: c.pubKeyFullHex });

            if (!parsed.ok) { if (parsed.error === 'format') badFormat.push(file.name); continue; }
            parsedFiles.push({ rows: parsed.rows, sentRows: parsed.sentRows });
            skippedRows += parsed.skipped || 0;
        }

        const addContacts = () => {
            contacts.sort((a, b) => b.knownAt - a.knownAt);   // the newest file knows best
            for (const c of contacts) if (!this.contacts.has(c.pubKeyFullHex)) this.contacts.put(c);
            this._updateContactsCount();
            this.contacts.schedulePersist();   // persist any contacts embedded in the CSVs
        };

        if (emptyFiles.length)
            alert(`Nothing to import — the file${emptyFiles.length > 1 ? 's are' : ' is'} empty (0 bytes): ${emptyFiles.join(', ')}`);
        if (badFormat.length)
            alert(`Unrecognised CSV format — expected columns: time, hash, repeater.\nSkipped: ${badFormat.join(', ')}`);
        if (skippedRows)
            alert(`${skippedRows} malformed row(s) were skipped (truncated, or with an invalid time / hash / repeater id).`);

        // Merge rows from all files into one batch.
        const rows = parsedFiles.flatMap(f => f.rows);
        const sentSnrRows = parsedFiles.flatMap(f => f.sentRows);
        if (rows.length === 0 && sentSnrRows.length === 0) { addContacts(); return; }
        await this._applyCsvImport(rows, sentSnrRows, addContacts);
    }

    // The import proper, after parsing. Returning early (e.g. the user declines
    // the merge prompt) is fine — _importCsvFiles restores the UI.
    async _applyCsvImport(rows, sentSnrRows, addContacts) {
        // Count what's actually stored, not just the small RAM window. The recent window
        // only holds the recent in-memory window (often a few dozen hashes), while
        // the disk may hold many thousands — so reporting its size here showed
        // a confusingly tiny number. Use the on-disk distinct-hash total when the
        // store is ready (this also warns correctly after a reload, when the RAM
        // window can be empty even though the disk is full).
        let existingCount = this.model.recentSize;
        if (this.model.ready) {
            try { existingCount = await this.model.countHashes(); } catch (_) {}
        }
        if (existingCount > 0) {
            if (!confirm(`There are already ${existingCount} packet(s) loaded. Packets from the CSV will be added; existing entries are kept unchanged. Continue?`)) {
                return;
            }
        }
        addContacts();
        // Show the whole import, not a zoom left over from earlier data.
        this._clearChartZoom();
        this._chartFullWindow = null;

        // Ascending time order so firstSeen and prefix resolution are correct
        rows.sort((a, b) => a.time - b.time);

        // Ensure imported historical data isn't immediately cleaned up by TTL
        this._disableAutoRemove();
        // Show all imported data regardless of previous display window setting
        const hideSelect = document.getElementById('hideSelect');
        if (hideSelect && hideSelect.value !== 'all') {
            hideSelect.value = 'all';
            Store.set('hide', 'all');
            this._applyHideSelect();
        }

        // Dedupe against already-persisted observations so re-importing the same
        // file is a no-op. The in-RAM merge only knows about the recent window;
        // older data lives on disk, so we check there too (keyed by hash, the
        // raw repeater id and the timestamp — the same identity a row exports as).
        const existingKeys = new Set();
        const existingSent = new Set();
        const inFile = new Set(rows.map(r => receptionKey(r.hash, r.repeater, r.time))), hashes = new Set(rows.map(r => r.hash));
        const known = o => { const key = receptionKey(o.hash, o.rawId, o.time); if (inFile.has(key)) existingKeys.add(key); };
        try {
            if (this.model.ready) {
                await this.model.flush();   // dedupe must also see still-buffered packets
                // One by one if they are few in a large capture. Otherwise it is faster
                // to read all of it from the time of the file (which the key has in it).
                if (hashes.size * 8 < existingCount) {
                    for (const hash of hashes) for (const h of savedHashes(hash)) (await this.model.obsForHash(h)).forEach(known);
                } else if (rows.length) await this.model.eachObs(rows[0].time, rows[rows.length - 1].time, known);
                if (sentSnrRows.length) await this.model.eachSent(-Infinity, Infinity, r => existingSent.add(r.time + '|' + r.rawId));
            }
        } catch (e) {
            console.warn('Import: the saved packets couldn\'t be read:', e);
            this._cantImport(true);
            return;
        }
        // What only memory has: saving isn't possible, or not at the moment.
        const unwritten = await this.model.unwritten();
        [...this.chartPoints, ...unwritten.obs].forEach(known);
        for (const r of unwritten.sent) existingSent.add(r.time + '|' + r.rawId);
        if (!this.model.opened) for (const r of this._sentSnrHistory) existingSent.add(r.time + '|' + r.col);
        if (this._cantImport()) return;   // (closed meanwhile)

        for (const row of rows) {
            const dedupeKey = receptionKey(row.hash, row.repeater, row.time);
            if (existingKeys.has(dedupeKey)) continue;   // already captured/imported
            existingKeys.add(dedupeKey);
            let packet = null;
            let meta = {};
            // A discover response's raw_hex is the whole companion frame (0x8E…),
            // not a LoRa packet: decoding it "succeeded" for a large share of
            // frames (header 0x8E parses as Direct/Ack) and relabelled the row
            // "Direct Ack" with a nonsense detail. Keep such rows as exported.
            const isDiscoverRow = row.hash.startsWith('DSC:') || /\bDSC$/.test(row.type || '');
            if (row.rawHex && !isDiscoverRow) {
                try {
                    const decoded = MeshCoreDecoder.decode(row.rawHex);
                    if (decoded.isValid) {
                        packet = decoded;
                        const p = decoded.payload?.decoded;
                        if (p) {
                            const dec = p.decrypted;
                            if (dec?.message != null) meta.text   = String(dec.message);
                            if (dec?.sender  != null) meta.sender = String(dec.sender);
                            if (p.appData?.name != null) meta.name = String(p.appData.name);
                            const lk = p.publicKey ?? p.pubKey ?? p.linkKey ?? p.key ?? null;
                            if (lk != null) meta.linkKey = String(lk);
                        }
                        const path = decoded.path || [];
                        const fi = path[0];
                        meta.pathLen       = path.length;
                        // NB: not `fi?.length / 2 ?? 0` — undefined/2 is NaN,
                        // and NaN is not nullish, so `?? 0` would let it through.
                        meta.pathItemBytes = decoded.pathHashSize ?? (fi != null ? fi.length / 2 : 0);
                        meta.totalBytes    = decoded.totalBytes;
                    }
                } catch (e) { console.warn('Hex decode failed for row:', row.rawHex?.slice(0, 20), e.message); }
            }
            // (see _handleDiscoverResp: the key has 32 or 8 bytes)
            if (isDiscoverRow && /^8e(?:[0-9a-f]{82}|[0-9a-f]{34})$/i.test(row.rawHex)) {
                const key = row.rawHex.slice(20).toLowerCase();
                meta.advType = parseInt(row.rawHex.slice(8, 10), 16) & 0x0F;
                meta.pubKeyHex = key.slice(0, 6).toUpperCase();
                meta.pubKeyFull = key.length === 64 ? key : null;
            }
            if (!meta.text   && row.csvText)   meta.text   = row.csvText;
            if (!meta.sender && row.csvSender)  meta.sender = row.csvSender;
            if (row.hopSnr && !meta.snrs) { meta.snrs = row.hopSnr; meta.pathLen = row.hopSnr.length - 1; }
            if (packet) this._ingestContactFromPacket(packet, row.time);

            const type = packet && !row.hash.startsWith('TR:')   // (see _ingestTrace)
                ? ([Utils.getRouteTypeName(packet.routeType), Utils.getPayloadTypeName(packet.payloadType)].filter(Boolean).join(' ') || row.type)
                : row.type;

            this._ingestPacket(row.hash, row.repeater, type, row.rawHex, row.snr, row.rssi, meta, packet, {
                source:     'import',
                timestamp:  row.time,
                lat:        row.lat,
                lon:        row.lon,
                remoteSnr:  row.remoteSnr,
            });
        }

        // Import SentSNR history rows (deduped against disk the same way).
        // The SNR value is exported in the uplink_snr column (the snr column is
        // left empty for these rows), so read it from there.
        for (const r of sentSnrRows) {
            if (existingSent.has(r.time + '|' + r.repeater)) continue;
            existingSent.add(r.time + '|' + r.repeater);
            const snr = r.remoteSnr ?? r.snr;
            // A sent record IS an SNR reading — a row without one (possible now
            // that empty numeric cells parse as null) has nothing to plot.
            if (snr == null) continue;
            const lat = r.lat, lon = r.lon;
            this._sentSnrHistory.push({ time: r.time, snr, col: r.repeater, label: r.csvText || r.repeater, lat: lat ?? null, lon: lon ?? null });
            this.model.bufferSent({ time: r.time, snr, rawId: r.repeater, label: r.csvText || r.repeater, lat, lon });
        }
        if (sentSnrRows.length) {
            this._sentSnrHistory.sort((a, b) => a.time - b.time);
            this._renderChart('snr');
        }

        // Freeze the chart clock at the last imported packet's time (+1 s) so all
        // imported data stays in view. This must happen BEFORE the wide-view
        // rebuild below: charts.rebuildBase buckets over [from, frozen-now], so if
        // the freeze still held an older value the most recent imported points
        // would be truncated from the base layer and only reappear on a zoom.
        // Freeze at the NEWEST data in the session — this import or anything
        // already there — never beyond it: importing an OLDER archive into a
        // session that holds newer data must not truncate that newer data out of
        // the base layer, but the freeze must not sit at the page-load time
        // either (the constructor's default), or a finite Display window drops
        // the whole import. Same rule as a resumed session (_initStore).
        const lastTime = rows.length ? rows.reduce((m, r) => Math.max(m, r.time), 0) : 0;
        if (!this._collecting && lastTime) {
            let newest = Math.max(lastTime, this._lastDataTime || 0);
            if (this.model.ready) {
                await this.model.flush();
                try {
                    const span = await this.model.obsSpan(-Infinity, Infinity);
                    if (span) newest = Math.max(newest, span.max);
                } catch (_) {}
            }
            this.windows.frozenAt = newest + 1_000;
        }

        // Persist the import to disk and rebuild the downsampled "All" overlay,
        // so imported (historical) data survives the RAM-window prune and shows.
        // Arm the loading toast: this rebuild is the same slow whole-capture
        // re-pagination as a Display-window change, and lags just as much on a
        // large import.
        if (this.model.ready) {
            await this.model.flush();
            await this._refreshWideView(true);
        }

        this._sortColumns();
        // Move the 3D map camera to show all imported points regardless of current GPS location
        this.signalMap?.fitCamera?.();
        this._renderMsgTable();
        this._renderRepTable();
        this._scheduleChartRender();
        this._updateStats();
        this._updateMapPins();
        this._updateShowAllBtn();
        this._updateEmptyState();
        // Record the post-import packet count immediately so a reload right after
        // an import still prompts to resume (the prompt keys off this count, and
        // the periodic heartbeat might not have run yet).
        this._dbHeartbeat();
        requestAnimationFrame(() => this._checkTableOverflow(true));
    }

    updateStatus(text, className) {
        if (this.statusTextEl) this.statusTextEl.textContent = text;
        this.statusEl.className = `status ${className}`;
        this._lastStatusText = text;
        // Mirror the connection status into the native foreground-service
        // notification so it reflects reality (including self-disconnects).
        this._refreshNativeStatus();
    }

    // Build the text shown in the Android foreground-service notification from
    // the current state: the base connection status, plus a speaker icon when
    // sound alerts are armed and capture is live, plus a paused marker when the
    // capture is stopped. In "disconnect only" mode there's no per-packet sound
    // (only a drop alarm), so the speaker is shown parenthesised — (🔊) — to
    // signal that it's armed but mostly quiet. No-op outside the Android wrapper.
    _refreshNativeStatus() {
        let text = this._lastStatusText || '';
        if (this._canSend() && this.conn.established) {
            const mode = this.soundSelect?.value || 'off';
            if (!this._collecting) text += ' — paused';
            else if (mode === 'disconnect') text = '(🔊) ' + text;   // alarm-only → parenthesised
            else if (mode !== 'off') text = '🔊 ' + text;
        }
        if (this._notSaving) text = "⚠ Packets can't be saved — " + text;
        try { window.AndroidScreen?.setStatus?.(text); } catch (e) {}
    }

    // Show the name/id of the currently connected device (same label as the
    // matching "Saved:" entry). Hidden by CSS while not connected.
    // The transport-derived label (BLE GAP name, "USB 1A86:7523", "WiFi
    // host:port"). Clearing it (disconnect) also drops the node name.
    _setConnectedDeviceName(name) {
        this._connBaseName = name || '';
        if (!name) this._deviceNodeName = null;
        this._renderConnectedName();
    }

    // The device's own configured node name — from SELF_INFO for companions,
    // from 'get name' for repeaters. Preferred over the transport label once
    // known (a USB port's vid:pid says nothing about WHICH node it is).
    _setDeviceNodeName(name) {
        const n = (name ?? '').trim();
        if (!n || n === this._deviceNodeName) return;
        this._deviceNodeName = n;
        this._renderConnectedName();
        // A companion says its name before it is saved: then saveSerialPort does this.
        if (this._connBaseName) this._saveNodeName();
    }

    // Remember it on the saved non-BT record too, so the Saved button says
    // "USB: 1A86:7523 (MyNode)" instead of just the port. BLE records keep
    // their GAP name (already the node's identity, kept fresh by
    // _refreshBleName).
    _saveNodeName() {
        const devices = this.getSavedDevices();
        const d = devices.find(x => x.id === this._lastConnectedId);
        if (!this._deviceNodeName || (d?.transport !== 'serial' && d?.transport !== 'wifi')) return;
        d.nodeName = this._deviceNodeName;
        Store.set('devices', JSON.stringify(devices));
        this._renderSavedDevices();
    }

    _renderConnectedName() {
        if (this.connectedNameEl) {
            this.connectedNameEl.textContent = this._deviceNodeName || this._connBaseName || '';
        }
    }

    // --- Utilities ---

    // Time-only today, "dd/mm HH:MM:SS" for any other day — see time-windows.js.
    _formatTime(timestamp) {
        return formatWhen(timestamp);
    }

    _formatTimeMs(timestamp) {
        return formatWhenMs(timestamp);
    }

    // `restarting`: by _restartDevice, not by the user.
    async disconnect({ restarting = false } = {}) {
        // The user explicitly asked to disconnect — suppress the surprise-
        // disconnect alarm that onDisconnected() would otherwise raise, and stop
        // any auto-reconnect cycle (and a reconnect pending after a restart).
        this._cancelAutoReconnect();
        if (!restarting) this._cancelRestart();
        // Cancel while a USB/WiFi port is still opening: nothing is connected
        // yet (no transport kind), so the BLE teardown below would run and stop
        // the capture service while the open carries on. Just drop the attempt.
        if (this._serialOpenToken && !this.serialPort) {
            this._serialOpenToken = null;
            // Settle the connection state as a deliberate disconnect, so a
            // later "Bluetooth on" / return to the app doesn't restart the
            // reconnect the user just cancelled.
            this.conn.intendDisconnect();
            this.conn.drop();
            this._resetConnectBtn();
            return;
        }
        this.conn.intendDisconnect();
        // Serial teardown is handled synchronously inside onDisconnected().
        if (this.conn.transportKind === 'serial') {
            if (this.conn.mode === 'repeater' && this.conn.established && !restarting) {
                const port = this.serialPort, pause = ms => new Promise(r => setTimeout(r, ms));
                this._stopRepeaterPolling();
                await Promise.race([this._stopRepeaterLog().catch(() => {}), pause(1000)]);
                if (this.serialPort === port && this._cliHeard) {
                    // No answer yet. It may be busy with a long log: then it
                    // reads this afterwards, also when we have left.
                    this._serialWriteText('log stop\r\n').catch(() => {});
                    await pause(200);
                }
                if (this.serialPort !== port) return;   // gone meanwhile
            }
            this._serialClosing = true;
            this.onDisconnected();
            return;
        }

        this._bleAttempt = null;   // an attempt still under way ends here
        // Grab it before onDisconnected nulls it
        const device = this.device;

        // Remove ALL event listeners synchronously before any async BLE operation so that
        // notifications arriving during gatt.disconnect can't update the UI.
        if (this._onGattDisconnected && device) {
            device.removeEventListener('gattserverdisconnected', this._onGattDisconnected);
            this._onGattDisconnected = null;
        }
        this._bleUnlisten?.();
        // Hide battery immediately — no BLE events can re-show it after this point
        if (this.batteryEl) this.batteryEl.classList.add('hidden');

        // No stopNotifications() first — see _connectToDeviceInner.
        if (device?.gatt) {
            await new Promise(resolve => {
                const onDisc = () => { device.removeEventListener('gattserverdisconnected', onDisc); resolve(); };
                device.addEventListener('gattserverdisconnected', onDisc);
                const t = setTimeout(resolve, 3000);
                try {
                    if (device.gatt.connected) device.gatt.disconnect();
                    else {
                        // Still connecting: disconnect() aborts the pending
                        // connect (natively it settles it), so a cancelled
                        // attempt can't complete later on its own.
                        try { device.gatt.disconnect(); } catch (_) {}
                        clearTimeout(t); device.removeEventListener('gattserverdisconnected', onDisc); resolve();
                    }
                } catch (_) { clearTimeout(t); resolve(); }
            });
        }

        this.onDisconnected();
    }

    // The page is going away. Chrome ends a page's subscriptions before its
    // connections, i.e. it would unsubscribe from the radio (which we avoid,
    // see _connectToDeviceInner) — so close the connection first. Not in the
    // Android app: there the link isn't Chrome's.
    _closeBleOnLeave() {
        if (this.device?.gatt && !window.__MESHCORE_NATIVE__) this.disconnect();
    }

    onDisconnected() {
        this._bleHelloDone?.(false);
        this.devicePos.release();   // while the position and the capture still stand
        this.releaseWakeLock();
        this._stopRepeaterPolling();
        clearInterval(this._silenceWatch);
        this._showRepeaterConsole(false);
        this._hideCompanionTools();
        clearTimeout(this._monitorDelay);
        clearInterval(this._connectionMonitor);
        this._monitorDelay = null;
        this._connectionMonitor = null;
        // Clean up listeners — needed when called from surprise disconnect (gattserverdisconnected event)
        if (this._onGattDisconnected) {
            this.device?.removeEventListener('gattserverdisconnected', this._onGattDisconnected);
            this._onGattDisconnected = null;
        }
        this._bleUnlisten?.();
        this.bleRxCharacteristic = null;
        // A BLE attempt that failed half-way (e.g. no NUS service, a rejected
        // notification setup) leaves the GATT link up — the radio then stops
        // advertising and can't be found again. Drop it (a no-op when the
        // link is already down).
        if (this.device?.gatt) { try { this.device.gatt.disconnect(); } catch (_) {} }
        // Writes queued for this connection must not run on the next one.
        this._serialWriteChain = null;
        // Serial teardown: release the reader lock (this unblocks the read loop)
        // and close the port. Releasing the lock with a read pending makes that
        // read() reject with a TypeError, which the read loop swallows.
        if (this._onSerialDisconnect && this.serialPort) {
            try { this.serialPort.removeEventListener('disconnect', this._onSerialDisconnect); } catch (e) {}
        }
        this._onSerialDisconnect = null;
        try { this.serialReader?.releaseLock(); } catch (e) {}
        this.serialReader = null;
        if (this.serialPort) {
            const sp = this.serialPort;
            this.serialPort = null;
            Promise.resolve().then(() => sp.close()).catch(() => {});
        }
        this._cliHeard?.(true);   // nobody will answer any more (see _cli)
        this._serialReadBuffer = new Uint8Array(0);
        this._serialTextBuffer = '';
        // (transport kind and mode are reset by conn.drop() at the tail below)
        this._sawCompanionFrame = false;
        this._sawRepeaterReply = false;
        this._sawRepeaterRaw = false;
        this._naps = null;
        this._napsNext = false;
        this._repeaterStockNoticed = false;
        this._pendingRaw = [];
        this._pendingPosFields = [];
        this._pendingNameQuery = false;
        clearTimeout(this._posQueryTimer);
        clearInterval(this._deviceRefreshTimer);
        this._deviceRefreshTimer = null;
        clearInterval(this._batteryPollTimer);
        this._batteryPollTimer = null;
        clearInterval(this._noisePollTimer);
        this._noisePollTimer = null;
        // _noiseSamples survive a disconnect on purpose — they're chart
        // history, pruned by time in _noteNoiseFloor.
        this._setDeviceLocation(null, null);
        this._setRadioConfig(null);
        // Clear any in-flight contact fetch so a fresh connection starts clean
        // (a stuck _contactsReceiving from an interrupted stream would otherwise
        // linger). The per-device lastmod markers are intentionally kept — each
        // only ever reflects a fully-completed sync with that companion.
        this._selfPubKey = null;
        this._contactsReceiving = false;
        this._contactsFetchActive = false;
        this._setContactsLoading(false);
        document.getElementById('repeaterNotice')?.classList.add('hidden');
        this.device = null; // null before hiding so queued battery events are ignored by guards below
        if (this.batteryEl) this.batteryEl.classList.add('hidden');
        this.updateStatus('Disconnected', 'disconnected');
        this._setConnectedDeviceName('');
        this._setConnectIdle();
        this._updateSoundHighlight();
        this._collecting = false;
        this._updatePauseBtn();
        if (this.emptyState) {
            const p = this.emptyState.querySelector('p');
            if (p) p.textContent = 'Connect to a MeshCore companion device via Bluetooth or USB to start monitoring RX logs.';
        }
        // A drop on an established connection that we didn't initiate ourselves
        // is a surprise disconnect — flash the screen red and sound the alarm.
        // While a reconnect cycle owns the recovery, drop() reports no surprise
        // and leaves the remembered lastDropWasSurprise alone (each failed
        // retry passes through here too — see ConnectionState.drop).
        const surprise = this.conn.drop({ midReconnect: this.reconnect.active });
        if (surprise) {
            this._playDisconnectAlarm();   // audible cue on every unexpected drop (if sound on)
            const id = this._lastConnectedId;
            if (this._autoReconnect && id && this._canAutoReconnect(id)) { this.reconnect.start(); this._startPairingWatch(); }
            else this._showDisconnectAlarm();
        }
        this._dbHeartbeat();
        // Settled disconnected with no reconnect running → tear down the
        // Android foreground service so its ongoing "Disconnected" notification
        // goes away (the user knows; keeping an un-dismissable notice is just
        // noise). A reconnect cycle keeps it up — the process must stay alive.
        this._stopCaptureServiceIfIdle();
    }

    // Stop the native foreground service when nothing needs it: not connected
    // nor about to be, and no packets waiting for free space (see _checkSaving),
    // which would be lost if Android ended the app. A later connect restarts it.
    // No-op off-Android.
    _stopCaptureServiceIfIdle() {
        if (this.device || this.serialPort || this._serialOpenToken || this.reconnect.active || this._restartPending) return;
        this._forgetCapture();
        this._serviceKept = this.model.stuck;
        if (this._serviceKept) return;
        try { window.AndroidScreen?.stopCapture?.(); } catch (_) {}
    }
}

let monitor;
function init() {
    monitor = new MeshCoreApp();
    // Exposed for the browser regression harness (tools/browser-check), which
    // needs to drive states a headless browser can't reach (e.g. "collecting"
    // without a real device). Not a public API.
    window.__mcApp = monitor;
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
        monitor?._syncWakeLock();
        // Recover audio promptly on return so the next packet beeps without a
        // one-packet delay. A plain suspend queued nothing (see the state skip
        // in _playRxSound); a Doze stall may have queued a few beeps before
        // the frozen-clock detector engaged — _muteAudioBurst silences those
        // for the first moments after the wake, so resume can't unleash them.
        monitor?._muteAudioBurst?.();
        monitor?.audioCtx?.resume?.()?.catch?.(() => {});
        // Returned to a session the phone silently dropped in the background?
        // Retry now rather than waiting for the next reconnect tick / BT event.
        monitor?._maybeReconnect?.();
        // The once-a-second position poll has slowed down meanwhile.
        if (monitor?._deviceRefreshTimer) monitor.devicePos.ask();
        monitor?._drawAgain?.();
    } else {
        monitor?.releaseWakeLock();
        monitor?._persistOnHide?.();
    }
});
// Leaving the page (close, reload, bfcache): same write-now as going hidden,
// and already when the browser asks whether to leave: what is written as late as
// at pagehide often doesn't reach the disk any more.
window.addEventListener('beforeunload', () => monitor?._persistOnHide?.());
window.addEventListener('pagehide', () => {
    monitor?._persistOnHide?.();
    monitor?._closeBleOnLeave?.();
});
