# MeshCore Signal Tester

Web application for real-time monitoring of mesh traffic from a MeshCore **companion radio** (Bluetooth, USB, or — in the Android app — WiFi) or a MeshCore **repeater** (USB serial CLI). The connected device type is auto-detected.

### Live app: [meshcore.kyblsoft.cz/signal-tester](https://meshcore.kyblsoft.cz/signal-tester)
#### Android app available on [F-Droid](https://f-droid.org/packages/cz.kyblsoft.meshcore.signaltester/) or as an APK in [repo releases](https://github.com/kybl/meshcore-signal-tester/releases).

[<img src="https://f-droid.org/badge/get-it-on.png" alt="Get it on F-Droid" height="80">](https://f-droid.org/packages/cz.kyblsoft.meshcore.signaltester/)

## Features

- **Connection** — connects to a MeshCore companion device over **Bluetooth** (Web Bluetooth) or **USB serial** (Web Serial); previously used devices appear as one-click reconnect buttons (USB ports are labelled by vendor/product id, since serial ports expose no name). The **Android app** adds a **WiFi** option — a raw TCP link to a companion in your network (same frame protocol as USB serial) — which browsers can't provide; it lists the radios it finds there (so far the Heltec V4 with an OLED display and firmware v1.19.0+), for others you enter the IP address and port, and the connection is saved for one-click reconnect too
- **Repeater support (USB)** — also connects to a MeshCore repeater, which exposes a plain-text CLI instead of the binary protocol; the device type (companion vs repeater) is auto-detected on connect. On stock firmware the app polls the packet log and neighbour table; on a `MESH_PACKET_LOGGING` build it decodes the live raw packet stream for full per-packet detail. See [Device detection](#device-detection)
- **Packet grouping** — groups every reception by message, so you can see at a glance which repeaters forwarded the same packet and compare their signal side by side. Packets are decoded with a lean patched fork of `@michaelhart/meshcore-decoder` ([github.com/kybl/meshcore-decoder](https://github.com/kybl/meshcore-decoder)) — type, path, last-hop repeater IDs, RSSI, SNR, payload fields — to drive the grouping and labelling. The fork adds public-channel message decryption, corrected Path decoding, and per-hop SNR on Trace packets
- **Seen repeaters table** — per-repeater statistics of the Display window (RX count, max/last RSSI, max/last SNR, last seen); sortable columns
- **SNR & RSSI history charts** — scrolling time-series per repeater; the RSSI chart shades the per-packet noise floor estimate (RSSI − SNR) and draws the radio's own measured noise floor (polled every ~10 s) as a dashed line that also covers quiet gaps with no packets; click a chart dot to highlight one repeater across all views and open that packet's row in the table; hover or tap a point for a tooltip with its exact SNR/RSSI, millisecond time and packet type (and the reception count for a clustered point); **zoom and pan the time axis** (mouse wheel, drag across a region, or pinch — both charts share one time window; double-click or **Reset zoom** to restore), and while measuring a zoomed view kept at the right edge keeps following new packets
- **Signal 3D map** — places each received packet as a dot at your GPS position; height encodes SNR (taller = higher SNR); nearby points are aggregated into clusters when zoomed out and shown individually as you zoom in; zooming out past the map grows it to cover what you see (up to ~30 km around), so repeaters a few km away can be brought into view; click a dot to select a repeater, turn the camera toward a repeater whose position is known, keep repeaters pinned on the map, or follow your own location as you move (**Center on me** toggles follow mode — any manual pan/rotate leaves it); while capturing live, the map keeps tiles loaded around your current position so you don't move off the map even when no packets are arriving (an imported dataset from elsewhere is left in place); map tile sources: Mapy.com (basic/outdoor/aerial/winter), OpenStreetMap and variants (OpenTopoMap, CyclOSM, Humanitarian, German, French), CARTO (Dark Matter / Positron / Voyager, each also without labels), Esri (Dark/Light Gray Canvas and World Imagery satellite), or **None** for a plain floor
- **Discover nodes** — sends an active discovery request; nearby nodes (firmware ≥ v1.10) reply with their public key, name, GPS position, and the SNR they measured for your uplink (hidden nodes — adverts off, firmware v1.18.0+ — don't answer). With a USB repeater it runs `discover.neighbors` on the repeater instead
- **Radio tools (companion)** — read and set the **TX power**; **Trace** a path of repeater IDs (`5E` = a round trip to a neighbour, showing how well it hears you and you hear it; `5E,8A,5E` = SNR of every hop; 1-, 2- and 4-byte IDs); switch the **RX gain** — the radio chip's boosted gain and, on boards that have one, the external LNA (firmware v1.18.0+, flagged when boosted gain is off) — and **restart** the device, after which the app reconnects by itself — or, over Bluetooth in a browser, asks you to connect again (on firmware v1.18+ through the CLI `reboot`: the classic `CMD_REBOOT` first rewrites unsaved contacts, and a restart that way has been seen to wipe the node's settings and key on an nRF52 board)
- **Device console** — type CLI commands and see the replies: a **repeater** over USB (its text CLI; the app's own polling pauses while a command runs), or a **companion** with firmware v1.18.0+ (protocol v14, `CMD_RUN_CLI_COMMAND`). Commands that would stop the capture or restart/erase the device ask first
- **Location capture** — every packet is geotagged for the 3D map. A **Packet position from** selector chooses the source: *This phone / browser* (the default) uses this device's own GPS — in the Android app this starts automatically once you grant the location permission while connecting, and keeps running in the background. Where there is no GPS signal, the app uses the position from WiFi and mobile networks if that is accurate to 100 m; a position that is no longer updated is used for 30 s more (2 minutes if you weren't moving), then packets are stored without one and a note next to the selector says so. *MeshCore device* instead stamps packets with the position the connected radio reports, needing no phone location permission — handy when the radio moves separately from you (on a car roof, a dog's collar…). A radio that loses its GPS signal goes on reporting its last position; with firmware v1.19.0+ the app checks the age of the fix, shows the state of the GPS next to the selector, and stores packets without a position once the fix is more than 30 s old. One-off GPS outliers are filtered out so your position marker doesn't jump
- **Received packets table** — one row per unique packet hash, one column pair (RSSI/SNR) per repeater, with columns ordered by recent activity (the most active repeaters first); click a cell to expand full packet detail with ms-precision reception time and raw hex; filterable
- **CSV import / export** — export the captured packets to a CSV file and re-import them later to review offline (several files can be selected and imported at once, merged into one session); contact metadata is embedded so repeater names and positions survive the round-trip; export covers the full on-disk history, not just what is in memory
- **Persistent capture** — the session is written to on-disk storage (IndexedDB) as it is captured, so it survives a page reload or app restart (you're asked whether to resume the previous session on launch; if you decline, it is deleted only after a second question, and otherwise offered again another time), and *Auto-remove: Never* keeps the whole history without growing memory without bound. Storage is isolated per browser tab. If the device's storage is full, the app makes room by deleting the oldest quarter of the capture; if that doesn't help, new packets wait in memory until there is space again (an export contains them, too). An alarm tells you about either. A browser may delete the data of websites when free space gets short (below about 2 GB); the app then tells you what was lost — export the captures you want to keep
- **Repeater ID prefix resolution** — path IDs can arrive as 1–3-byte prefixes of full 4-byte node IDs; the app progressively promotes shorter labels to longer ones, and splits columns into collision labels (e.g. `1234/1289`) when an ID turns out to be ambiguous
- **Pause / Resume** — suspend data collection without disconnecting; collection pauses automatically on disconnect and resumes on reconnect; an automatic reconnect leaves it stopped if you had stopped it yourself
- **Sound** — optional per-packet audio (off / **disconnect only** / short / medium / long, the last three of increasing duration). A packet with a **new** hash opens with a short wooden knock; every reception — including repeats of the same packet arriving via other repeaters — then adds a bell note whose pitch scales with SNR (0 dB = base, ±10 dB = ±1 octave), so one packet heard via five repeaters plays one knock and five pitched notes. *disconnect only* stays silent per-packet but still sounds the disconnect alarm, and any non-off setting sounds it too; when a repeater filter is active, only the filtered repeater(s) trigger sound
- **Auto-remove** — permanently deletes captured data older than a chosen window (30 s … 12 h, or **Never** — the default); packets, signal history, Seen Repeaters and 3D-map points all expire together, and collision labels are recalculated as their evidence ages out
- **Display window** — separate from Auto-remove: controls how far back each view (tables, charts, 3D map) shows, *without* deleting anything (30 s … 12 h, or **All**); defaults to 15 min and can be set no longer than Auto-remove
- **Repeater filter** — comma-separated prefix filter that applies to all sections simultaneously (table, charts, map)
- **Keep screen on** — optional toggle (default on) that prevents the screen from sleeping while collecting data
- **Device battery** — displays the connected device's battery level, derived from the voltage it reports (MeshCore battery event) — more reliable than the BLE Battery Service, which some devices misreport as a flat 100%
- **Device identity & radio preset** — the connection status box shows the connected node's name and, matched against a built-in table of the standard MeshCore radio presets (frequency, bandwidth, spreading factor, coding rate), which preset the radio is running; the official online list is consulted only when the radio reports settings the built-in table doesn't recognise (at most once a day), so most installs never make that request at all. For a companion it also shows the firmware and protocol version (from `CMD_DEVICE_QUERY`), in amber when the firmware is too old for some Radio tools
- **Dated timestamps** — packet times show just the clock when they fall on today's date and add the date when they don't, so an overnight or imported capture stays unambiguous (the switch is midnight-safe)
- **Disconnect alarm** — a full-screen warning (and an audible alarm when Sound is enabled) when an established connection drops unexpectedly (cable unplugged, device reset, out of range) or the device hasn't answered for 90 s (a repeater with power saving on excepted); a deliberate disconnect or a restart from Radio tools doesn't trigger it
- **Auto-reconnect** — optional toggle (next to the connect buttons) that, after an unexpected drop, silently retries the last device a few times before the disconnect alarm fires (the Android app goes on retrying once a minute, and asks you to allow the access to a USB radio that was unplugged); shown only where a silent reconnect is possible — the Android app, or desktop Chrome/Edge (there for USB; Bluetooth needs the experimental `chrome://flags/#enable-web-bluetooth-new-permissions-backend`), but **not** in a mobile browser, where every connection needs a manual device-picker confirmation
- **Light / dark theme** — toggle in the header
- **Text size** — UI scale selector (Small → Larger) for small or high-DPI screens
- **Adjustable dot size** — independent controls for the 2D chart dots (header slider) and the 3D map dots (⚙ menu)
- **Device location on the 3D map** — optionally shows the connected device's own position as an upside-down blue cone (3D map ⚙ menu, off by default). A companion reports the last position its GPS found, or its configured advert position if there is none; a repeater reports its static configured position. Hidden when the device has no position set

## Screenshots

<img src="docs/charts.webp" width="100%" alt="Seen Repeaters table and SNR/RSSI history charts">

*Seen Repeaters table with per-repeater statistics, SNR history chart (incoming + outgoing ★), and RSSI history with noise floor estimate.*

<img src="docs/3dmap.webp" width="100%" alt="Signal 3D map">

*Signal 3D map — each dot is positioned at the GPS location where the packet was received; height encodes SNR.*

<img src="docs/packets.webp" width="100%" alt="Received Packets table with expanded packet detail">

*Received Packets table grouped by message hash; expanded row shows full decoded packet including path, payload, and GPS position.*

## Requirements

- **Bluetooth** needs a Chromium browser (Chrome, Edge, or Opera) — Web Bluetooth isn't available in Firefox or Safari
  - **iPhone / iPad:** regular browsers there don't support it, including Chrome and Edge, which use Safari's engine
  - **Linux:** it is off by default in Chrome — set `chrome://flags/#enable-web-bluetooth` to Enabled and restart the browser
  - The device list shows radios whose name starts with "MeshCore" and any device that offers the same Bluetooth service, so a radio with a custom Bluetooth name (`set ble.name`, firmware v1.19.0+) is there too — and possibly an unrelated gadget. A device that doesn't answer is shown as *Connected, no answer yet* and isn't added to the saved devices
- **USB serial** works in those Chromium browsers and, since **Firefox 151** (desktop, 2026), in Firefox too — both ship the Web Serial API
- Page must be served over **HTTPS or localhost**
- The **Android app** needs Android 8 or newer, and version 94 (2021) or newer of *Android System WebView*, which is updated through the app store. On a phone without Google Play it may be older; the app then says so

## How to use

1. Serve the directory over HTTPS or open `index.html` via `localhost`
2. Click **Connect Bluetooth** (wireless) or **Connect USB** (wired serial) — or, in the Android app, **Connect WiFi** (a companion in your network) — and select your MeshCore device — a companion radio, or (over USB) a repeater; the type is auto-detected (see [Device detection](#device-detection))
3. Packet data appears automatically as the device receives mesh traffic

## Android app

A native Android wrapper is available for field use — see [`android/`](android/README.md).

The key benefit over a browser tab: the radio link (Bluetooth, USB, or WiFi) and GPS run in a **native foreground service**, so data collection keeps going with the screen off or the app in the background. A browser tab suspends and drops the connection when the screen turns off; the Android app doesn't.

The Android app also adds a **WiFi** connection option — a raw TCP link to a companion in your network — which a browser can't provide, since browsers have no raw-socket API.

Install it from [F-Droid](https://f-droid.org/packages/cz.kyblsoft.meshcore.signaltester/) (updates arrive automatically in the F-Droid client), or download the APK from [GitHub releases](https://github.com/kybl/meshcore-signal-tester/releases).

**iOS:** There is no iOS version. This is a hobby project and the author doesn't own an iOS device to build or test on.

## File structure

| File | Description |
|------|-------------|
| `index.html` | Main page |
| `style.css` | Styles |
| `app.js` | Application logic (Bluetooth, decoding, rendering) |
| `signal3d.js` | Three.js-based 3D signal map |
| `radio-finder.js` | Finds radios in the WiFi network (Android app only) |
| `native-bridge.js` | No-op on the web; bridges Bluetooth, USB serial, WiFi (TCP) and Geolocation to native code inside the Android app |
| `vendor/` | Locally bundled JS deps (three.js, MapControls, meshcore-decoder) so the app runs fully offline |
| `android/` | Native Android wrapper for background (screen-off) capture |

## Transport protocols

All three transports carry the same MeshCore companion command/response frames; only how each frame is delimited differs.

### Bluetooth — Nordic UART Service (NUS)

| Role | UUID |
|------|------|
| Service | `6e400001-b5a3-f393-e0a9-e50e24dcca9e` |
| Write (app → device) | `6e400002-b5a3-f393-e0a9-e50e24dcca9e` |
| Notify (device → app) | `6e400003-b5a3-f393-e0a9-e50e24dcca9e` |

Each BLE notification (and each write) carries exactly one complete frame — no extra framing.

The app subscribes to the notify characteristic when it connects and doesn't unsubscribe when it disconnects. An nRF52 radio saves every change of the subscription to its flash; if it is saving its contacts at that moment, firmware up to v1.19.0 can lose its settings. A subscription that stays on causes no such write.

Frames are written without response if the radio offers that (nRF52), otherwise *with* response (ESP32, Pico W) — one at a time, as some browsers refuse a write while another one is under way. An ESP32 that isn't paired yet refuses a write with response, and that is what makes the system ask for the PIN; the other kind it would drop silently. The connection counts once the radio has answered `CMD_APP_START`. Until then the app repeats it every 5 s, always with response from the second time on.

### USB — Web Serial

Opened at **115200 baud**. The byte stream is split into frames with a 3-byte header:

| Byte | Meaning |
|------|---------|
| 0 | Frame type — `0x3c` (`<`) app → radio, `0x3e` (`>`) radio → app |
| 1–2 | Payload length, unsigned 16-bit little-endian |
| 3… | Payload (the same frame body sent over BLE) |

The app accumulates incoming bytes and extracts complete frames as they arrive, resynchronising past any unexpected bytes. This matches the framing used by [`meshcore.js`](https://github.com/meshcore-dev/meshcore.js) and the official MeshCore web app.

### WiFi — raw TCP (Android app only)

A companion that is in a WiFi network listens on a TCP port and speaks the **exact same `0x3c`/`0x3e` + 16-bit-length framing as USB serial**, so the app reuses its serial frame parser unchanged. Browsers can't open raw TCP sockets, so this transport exists only in the native Android wrapper: native code opens the socket and bridges the byte stream to the web layer. This mirrors how the official cross-platform MeshCore app reaches a WiFi companion.

Many ESP32 radios have WiFi in their Bluetooth firmware, too (v1.18.0+). To get such a radio into your network, connect over Bluetooth and type into the **Companion console**: `set wifi.ssid <name>`, `set wifi.pwd <password>` and `reboot`. A while later `get wifi.ip` tells its address. (These radios only see 2.4 GHz networks.)

A Heltec V4 with an OLED display (the firmware for the one with a color display lacks it) and firmware v1.19.0+ announces itself in the network as `_meshcore._tcp` (multicast DNS), with the name of the node. While the WiFi form is open, the app asks for this service every 3 s and lists who answers. It also asks before it reconnects to a radio found this way, so it finds it even if its address has changed. Any other radio needs its IP address and port (5000 unless the firmware was built with another one).

### Common command flow

On connect the app sends `CMD_APP_START` (opcode `0x01`) to enable push notifications. The device then sends every packet it receives (opcode `0x88`: SNR, RSSI and the raw packet), the answers to **Discover nodes** (`0x8e`) and finished traces (`0x89`), plus its battery voltage when asked (`0x0c`). `CMD_DEVICE_QUERY` (`0x16`) asks for the firmware's protocol version, which decides what the Radio tools offer. It is sent once the contact list has been read — or, when packets take their position from the radio, before it, together with the question about the GPS (see below), so that the age of the position is known from the first packet on.

While packets take their position from the radio, the app repeats `CMD_APP_START` about once a second: the reply, `SELF_INFO` (`0x05`), carries the position. It says nothing about the age of the position, so with protocol v14+ the app also runs the CLI command `gps` every 5 s; since firmware v1.19.0 its reply tells how old the GPS fix is and from how many satellites. (The command is sent as `st|gps`. The firmware repeats that prefix in the reply, so it can't be confused with the reply to a console command.)

The radio updates the position it reports once a second. So when it tells the app that its GPS has found the signal again, the position it sends may still be the one from before. It counts once it has changed (without a signal it stands still), or was read more than a second after the new fix. Another app can make that interval longer (custom variable `gps_interval`), which this app can't see. Restarting the radio resets it with firmware v1.19.0; older versions keep it.

A browser slows down the timers of a hidden page, so a packet that finds the last reading more than 3 s old asks for a new one itself and waits for it, normally 2 s at most. (The Android app keeps the timers running while it is connected, see [`android/`](android/README.md).)

Radio tools use `CMD_SET_RADIO_TX_POWER` (`0x0c` → OK/ERR; the current and maximum power come from `SELF_INFO`), `CMD_SEND_TRACE_PATH` (`0x24` → `RESP_CODE_SENT`, then `PUSH_CODE_TRACE_DATA` `0x89`, whose flags give the path hash size), `CMD_RUN_CLI_COMMAND` (`0x42` → `RESP_CODE_CLI_REPLY` `0x1d`, protocol v14+; also used for the RX gain switches) and `CMD_REBOOT` (`0x13` + `"reboot"`). These run one at a time; the battery, noise-floor and position polls pause while a reply is awaited.

## Device detection

The app supports two kinds of MeshCore device and figures out which one is attached without the user choosing.

### Companion vs. repeater

| | Companion radio | Repeater |
|---|---|---|
| Protocol | Binary companion frames | Plain-text CLI |
| Bluetooth | ✅ (always assumed) | ❌ |
| WiFi (TCP) | ✅ (always assumed, Android app only) | ❌ |
| USB serial | ✅ *if* the firmware has USB support (many companion builds are Bluetooth-only) | ✅ |
| Data model | Device pushes every RX packet, fully decoded (path, last hop, SNR, RSSI) | App pulls data over the CLI; detail depends on firmware (see below) |

Which repeater a packet was heard from is known for **flooded** packets only: each repeater adds its ID to the path before it sends the packet on, so the last one is the one heard. A packet with a fixed route carries the repeaters it still has to go through, not those it has passed, so it is left out (a repeater with stock firmware doesn't tell either way, see [below](#repeater-firmware-stock-vs-logging-build)). A **trace** is recorded: it tells how far it has come.

Over **Bluetooth** — and over **WiFi** in the Android app — the device is always treated as a companion (a repeater offers neither transport). Over **USB** the app probes the freshly opened port (115200 baud) in three phases:

1. **Companion probe** — sends `CMD_APP_START` (`0x01`) and a contacts request (`CMD_GET_CONTACTS`, `0x04`). A companion answers with a `0x3e` (radio→app) frame → connect as companion.
2. **Repeater probe** — if no frame arrives, switch the read loop to text mode and send `ver`. A repeater replies over its CLI → connect as repeater.
3. **Neither** — report an unsupported device. The common cause is a companion plugged in by USB whose firmware speaks the protocol over Bluetooth only.

### Repeater firmware: stock vs. logging build

A repeater is polled over its CLI, and how much it can report depends on how the firmware was compiled:

- **Stock firmware** — the app turns the packet log on (`log start`, repeated with every poll, as a repeater that restarts forgets it), reads it every 2.5 s (`log`) and erases what it has read (`log erase`). It also polls the neighbour table (`neighbors` every 5 s). Log summary lines carry SNR, RSSI and the route (direct/flood) but **not the last hop's identity** — a flood line names the packet origin, not the node actually heard. Those packets are bucketed into two pseudo-columns rather than a real repeater ID:
  - **direct** — sent along a fixed route, mostly by a radio nearby, such as your own companion
  - **unknown** — flooded; it may have come through any number of repeaters

  The neighbour table is the only source of per-node signal here, and only yields SNR (no RSSI), only for direct neighbours, at a slow cadence. **Discover nodes** sends `discover.neighbors` to refresh it on demand.

  The repeater writes the log into its flash memory; on an nRF52 board that is the small one that holds its settings, too. **Disconnect** turns the log off again (`log stop`, `log erase`), so use it before you unplug the repeater, which otherwise goes on logging until it restarts.

  The app gives its commands one at a time, each when the last one has been answered: repeaters with firmware older than v1.10.0 (and room servers, which have the same CLI) take commands that arrive together for a single one.

  Turn **power saving** off while you measure: `powersaving off` in the Repeater console (firmware v1.12.0+; it is off unless somebody turned it on). With it on, an ESP32 repeater sleeps between the packets from two minutes after its start and hardly hears the app, so the packets are read late and get the time and position of that later moment. The app asks for the setting after connecting; while it is on, silence doesn't count as a lost connection.
- **Logging build (`MESH_PACKET_LOGGING`)** — the repeater streams every received packet live as a raw hex dump (`U RAW: …`) plus a summary line. The app decodes the raw dump for the full path — recovering the **real last-hop repeater ID** — and pairs it with the summary line for SNR/RSSI, giving companion-grade detail. The first raw dump switches the app into this mode: it turns the now-redundant packet log off, which would otherwise duplicate every packet. This is the recommended firmware for a repeater used as a measurement node.

## References

- [MeshCore Decoder](https://github.com/michaelhart/meshcore-decoder) — TypeScript library for packet decoding ([patched fork](https://github.com/kybl/meshcore-decoder) used here)
- [Web Bluetooth API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Bluetooth_API) — MDN documentation
- [Web Serial API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Serial_API) — MDN documentation
- [Nordic UART Service](https://nrfconnectdocs.nordicsemi.com/ncs/latest/nrf/libraries/bluetooth/services/nus.html) — NUS specification
- [meshcore.js](https://github.com/meshcore-dev/meshcore.js) — reference JS client (BLE / serial / TCP transports)

## Author

Created by **[Aleš Janda](https://alesjanda.cz)** with the help of [Claude Code](https://claude.ai/code). Feedback, bug reports, and questions are welcome at [ales.janda@kyblsoft.cz](mailto:ales.janda@kyblsoft.cz) or via [GitHub Issues](https://github.com/kybl/meshcore-signal-tester/issues).
