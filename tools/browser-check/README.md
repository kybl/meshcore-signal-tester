# Browser regression check

A headless-browser harness that drives the real page in Chromium and asserts
DOM-level behaviour that the pure unit tests (`node --test`) can't reach: that
imported data flows into the stats/tables, that the Received Packets column
**sort order** is right, and that Clear data resets the view.

It is deliberately **outside** `test/` (so `node --test` ignores it) and outside
the APK's `copyWebApp` list / CI path filters, because it needs a browser and is
an agent/local tool, not a shipped artifact.

## What it does not cover

- **Live USB/WiFi capture** — there's no device; data is injected via CSV
  import (timestamps are relative to `now()` so the recent-window sort key is
  deterministic). Only for a few checks `fixes-check.mjs` puts a stand-in for a
  repeater or a companion behind the serial port.
- **Bluetooth with a real radio** — `ble-check.mjs` uses an emulated one (see
  below). Pairing, radio range and timing, and the Android app's own Bluetooth
  code need a device.
- **3D-map visuals** — WebGL runs in software (swiftshader), so map appearance
  (clustering, dot rendering, camera) must still be checked on-device.
- **Android WebView specifics** — native `confirm()` dialogs, IndexedDB quotas,
  on-device performance.

## Run

```sh
cd tools/browser-check
npm i                 # installs playwright-core (no browser download)
node check.mjs
node fixes-check.mjs  # targeted checks for specific past bugs (see below)
node ble-check.mjs    # the Bluetooth connection, with an emulated radio (see below)
```

`fixes-check.mjs` pins behaviour fixed in 1.3.2 that needs a real page: script
in an imported CSV never executes, truncated rows are skipped and reported, a
duplicated tab gets its own session while a plain reload keeps its own,
yesterday's data stays visible with a 1 h Display window (import and resume),
discover rows keep their type, and a theme flip recolours the SNR/RSSI cells.
Later additions: a saved capture is deleted only after a second question, one
that the browser deletes during the capture raises an alarm and is saved again,
a full storage costs no more packets than necessary and an export then contains
those that couldn't be saved, two tabs never share a capture, packets get no
outdated position of the phone or computer, a USB radio plugged in again waits
for Android's permission, a repeater writes its packet log only while the app
reads it, old firmware gets its commands one at a time, no packet counts twice, a
device that falls silent counts as disconnected (unless it is a repeater with
power saving on), with Auto-remove everything old leaves all the views and doesn't
come back, a capture just loaded isn't deleted by it, a stopped capture stays as it
is, outgoing points stay as long as the Display window says, and map tiles that
couldn't be loaded are asked for again. Newer sections cover older, merged and
foreign files and "Clear data"; the labels, numbers and clicks in the tables and
charts; what a long capture costs (reading, drawing, deleting); the 3D map (tiles
that are slow or don't come, what it shows and from where, its dots and markers);
two repeaters whose IDs begin alike; what is shown after a full storage has got
room again; and reading the page while packets come in.

`ble-check.mjs` puts a fake companion radio behind Chromium's Web Bluetooth (the
DevTools domain `BluetoothEmulation`) and watches what the app sends it: that
connecting and disconnecting never unsubscribes (which makes an nRF52 radio
write its settings), that a slow, silent or canceled connection doesn't upset
the next one, that a radio not paired yet connects once its PIN is entered, that
no two writes overlap, that the picker offers radios with a name of their own,
that packets get the radio's position only while its GPS fix is current, and
that after "Restart device" there is one connection again, or none if the user
disconnects meanwhile, and that a radio which falls silent counts as
disconnected. Some scenarios run the Android app's page:
`native-bridge.js`, with a stand-in for the native code behind it. They check
that a capture goes on with the screen off (packets are saved, nothing is
drawn), that a page replacing one that has died gets the radio back, that a
radio that was lost isn't reconnected while the user chooses another one, that
Bluetooth and WiFi don't connect at once, that radios in the WiFi network are
found, also at a new address, and that the app isn't let go while packets wait
for space on a full storage. The script
imitates two habits of Chrome the emulation lacks: frames go to the object that
made the subscription, and a write is refused while another one is under way.
Pass part of a scenario's name to run only that one; `APP_ROOT=<dir>` runs it on
another version of the app, to compare. It needs Chromium's *headless shell*.

Chromium is auto-detected from `PLAYWRIGHT_BROWSERS_PATH` or `/opt/pw-browsers`
(the pre-provisioned build). The script starts its own static server, so no
other setup is needed. Exit code is non-zero if any check fails.

## Adding checks

Each check is a `check(name, condition, detail)` call in `check.mjs`. When you
fix a DOM-observable bug, add a check that would have failed before the fix —
e.g. the current column-order check would fail under the pre-fix sort (which
ranked by last RSSI instead of first-page presence).
