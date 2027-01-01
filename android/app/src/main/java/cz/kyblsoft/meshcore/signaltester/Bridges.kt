package cz.kyblsoft.meshcore.signaltester

import android.content.Context
import android.os.PowerManager
import android.webkit.JavascriptInterface

/**
 * JavaScript interface exposed as `window.AndroidBle`. Methods mirror the
 * surface that native-bridge.js calls. They run on a WebView binder thread,
 * so they only dispatch into the managers and return promptly.
 */
class BleBridge(private val activity: MainActivity) {

    @JavascriptInterface
    fun requestDevice(reqId: String, filtersJson: String) {
        activity.requestDevice(reqId, filtersJson)
    }

    @JavascriptInterface
    fun getDevices(reqId: String) {
        activity.getKnownDevices(reqId)
    }

    @JavascriptInterface
    fun connect(reqId: String, deviceId: String) {
        activity.checkBatteryOptimization()
        activity.main.post {
            activity.ensureConnectPermissions(
                onDenied = { activity.jsApi.resolve(reqId, false, errJson(BridgeError.SECURITY, "Bluetooth permission not granted")) }
            ) {
                activity.ble.connect(reqId, deviceId, activity.isPageShown)
            }
        }
    }

    @JavascriptInterface
    fun disconnect(deviceId: String) {
        activity.ble.disconnect(deviceId)
    }

    @JavascriptInterface
    fun isConnected(deviceId: String): Boolean = activity.ble.isConnected(deviceId)

    /** Android's bond state for the device: 10=NONE, 11=BONDING, 12=BONDED,
     *  -1 unknown. The connection log compares it around connects — a BONDED
     *  phone that still gets a pairing dialog means the DEVICE lost its bond
     *  (e.g. its config filesystem was wiped by a battery-death reset).
     *  BLUETOOTH_CONNECT is held while connected (declared in the manifest);
     *  the read is wrapped anyway, so suppress lint like BleManager does. */
    @android.annotation.SuppressLint("MissingPermission")
    @JavascriptInterface
    fun bondState(deviceId: String): Int = try {
        val mgr = activity.getSystemService(android.content.Context.BLUETOOTH_SERVICE) as android.bluetooth.BluetoothManager
        mgr.adapter?.getRemoteDevice(deviceId)?.bondState ?: -1
    } catch (e: Exception) { -1 }

    @JavascriptInterface
    fun write(reqId: String, deviceId: String, serviceUuid: String, charUuid: String, base64: String, withResponse: Boolean) {
        activity.ble.write(reqId, serviceUuid, charUuid, base64, withResponse)
    }

    @JavascriptInterface
    fun read(reqId: String, deviceId: String, serviceUuid: String, charUuid: String) {
        activity.ble.read(reqId, serviceUuid, charUuid)
    }

    @JavascriptInterface
    fun startNotifications(reqId: String, deviceId: String, serviceUuid: String, charUuid: String) {
        activity.ble.setNotifications(reqId, serviceUuid, charUuid, true)
    }

    @JavascriptInterface
    fun stopNotifications(reqId: String, deviceId: String, serviceUuid: String, charUuid: String) {
        activity.ble.setNotifications(reqId, serviceUuid, charUuid, false)
    }
}

/**
 * JavaScript interface exposed as `window.AndroidSerial`. Mirrors the subset of
 * the Web Serial API that app.js uses. Methods run on a WebView binder thread,
 * so they dispatch onto the activity/serial manager and return promptly.
 */
class SerialBridge(private val activity: MainActivity) {

    @JavascriptInterface
    fun requestPort(reqId: String, filtersJson: String) {
        activity.main.post { activity.requestSerialPort(reqId) }
    }

    @JavascriptInterface
    fun getPorts(reqId: String) {
        activity.main.post { activity.serial.getGrantedPorts(reqId) }
    }

    @JavascriptInterface
    fun askAgain(reqId: String, vendorId: Int, productId: Int) {
        activity.main.post { activity.serial.askAgain(reqId, vendorId, productId) }
    }

    @JavascriptInterface
    fun open(reqId: String, portId: String, baudRate: Int) {
        activity.checkBatteryOptimization()
        activity.main.post {
            // USB doesn't need Bluetooth permissions; location is requested only
            // while packets are geotagged from the phone GPS (wantsPhoneLocation).
            // USB works without location, so a location denial must still connect
            // (just without GPS) rather than hang or reject.
            activity.ensureConnectPermissions(
                includeBluetooth = false,
                onDenied = { activity.startCapture(); activity.serial.open(reqId, portId, baudRate) }
            ) {
                activity.serial.open(reqId, portId, baudRate)
            }
        }
    }

    @JavascriptInterface
    fun close(portId: String) {
        activity.serial.close(portId)
    }

    @JavascriptInterface
    fun write(reqId: String, portId: String, base64: String) {
        activity.serial.write(reqId, portId, base64)
    }
}

/**
 * JavaScript interface exposed as `window.AndroidWifi`. Opens a raw TCP socket
 * to a MeshCore WiFi companion (same binary frame protocol as USB serial).
 * Methods run on a WebView binder thread, so they dispatch onto the activity /
 * TcpManager and return promptly.
 */
class WifiBridge(private val activity: MainActivity) {

    @JavascriptInterface
    fun open(reqId: String, host: String, port: Int) {
        activity.checkBatteryOptimization()
        activity.main.post {
            // TCP needs no Bluetooth permission; location is requested only while
            // packets are geotagged from the phone GPS (wantsPhoneLocation).
            // TCP works without location, so a denial must still connect.
            activity.ensureConnectPermissions(
                includeBluetooth = false,
                onDenied = { activity.startCapture(); activity.wifi.open(reqId, host, port) }
            ) {
                activity.wifi.open(reqId, host, port)
            }
        }
    }

    @JavascriptInterface
    fun write(reqId: String, base64: String) {
        activity.wifi.write(reqId, base64)
    }

    @JavascriptInterface
    fun close() {
        activity.wifi.close()
    }

    /** Ask everybody in the local network, to find radios there. */
    @JavascriptInterface
    fun ask(base64: String) {
        NetworkQuery.ask(base64, activity.jsApi)
    }
}

/**
 * JavaScript interface exposed as `window.AndroidGeo`.
 */
class GeoBridge(private val activity: MainActivity) {

    /** Real ACCESS_*_LOCATION grant state, so the polyfilled
     *  navigator.permissions.query reports 'prompt' before the user has granted
     *  it (instead of auto-claiming 'granted'). */
    @JavascriptInterface
    fun hasPermission(): Boolean = activity.hasLocationPermission()

    /** …and for the precise location, not only the approximate one? */
    @JavascriptInterface
    fun hasPrecise(): Boolean = Permissions.hasPreciseLocation(activity)

    @JavascriptInterface
    fun startUpdates() {
        // Request the runtime location permission first (mirrors the BLE/USB
        // connect flow) — without this the very first "Enable location" tap hit
        // a SecurityException and silently failed with "permission denied".
        activity.main.post {
            activity.ensureLocationPermission { activity.startLocation() }
        }
    }

    /** Only the approximate location is allowed: ask for the precise one. */
    @JavascriptInterface
    fun askPrecise() {
        activity.main.post {
            activity.askPreciseLocation { activity.startLocation() }
        }
    }

    // On the main thread like the start, so that the two can't swap places.
    @JavascriptInterface
    fun stopUpdates() {
        activity.main.post { activity.location.stop() }
    }

    /** Has Android found that the phone has been lying still for a long time
     *  (Doze)? Up to Android 11 it turns the GPS off then. */
    @JavascriptInterface
    fun isResting(): Boolean =
        (activity.getSystemService(Context.POWER_SERVICE) as PowerManager).isDeviceIdleMode

    @JavascriptInterface
    fun getCurrent() {
        activity.main.post {
            activity.ensureLocationPermission { activity.location.current() }
        }
    }
}
