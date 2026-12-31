package cz.kyblsoft.meshcore.signaltester

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.BluetoothStatusCodes
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.widget.Toast
import org.json.JSONObject
import java.util.ArrayDeque
import java.util.UUID

/**
 * Owns the single active GATT connection and serialises GATT operations
 * (Android allows only one outstanding read/write/descriptor op at a time).
 * Results are pushed back to JavaScript through [JsApi].
 */
@SuppressLint("MissingPermission")
class BleManager(private val context: Context, private val js: JsApi) {

    private val main = Handler(Looper.getMainLooper())

    // Written on the main thread (connect/handleAdapterDown), read on the
    // binder callback threads (onConnectionStateChange, onServicesDiscovered,
    // handleNotify) — all must be @Volatile or a callback can read a stale
    // null connectReqId and silently drop the connect resolution, leaving the
    // JS connect() promise pending forever.
    @Volatile private var gatt: BluetoothGatt? = null
    @Volatile private var deviceAddress: String? = null
    @Volatile private var connected = false

    @Volatile private var connectReqId: String? = null

    // Each entry keeps its reqId alongside the closure so clearQueue() can
    // settle queued-but-unstarted ops (their JS awaits would hang otherwise).
    private val opQueue = ArrayDeque<Pair<String, () -> Unit>>()
    private var opBusy = false
    private var pendingReqId: String? = null

    // When the Bluetooth adapter is turned off (e.g. airplane mode), Android
    // frequently does NOT deliver onConnectionStateChange(STATE_DISCONNECTED) for
    // an active GATT — so the connection would look alive forever and the page
    // would never notice the drop or try to reconnect. Watch the adapter state
    // and surface adapter-down as a disconnect ourselves.
    private var adapterReceiverRegistered = false
    private val adapterReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            if (intent.action != BluetoothAdapter.ACTION_STATE_CHANGED) return
            when (intent.getIntExtra(BluetoothAdapter.EXTRA_STATE, BluetoothAdapter.ERROR)) {
                BluetoothAdapter.STATE_TURNING_OFF, BluetoothAdapter.STATE_OFF ->
                    main.post { handleAdapterDown() }
                // Adapter came back (e.g. airplane mode off): let the page decide
                // whether to restart auto-reconnect. The receiver stays registered
                // after a disconnect precisely so we can still catch this.
                BluetoothAdapter.STATE_ON ->
                    main.post { js.bleAdapterOn() }
            }
        }
    }

    // Registered on the first connect and kept for the app's lifetime: we must
    // keep hearing adapter state even while disconnected, so STATE_ON (Bluetooth
    // back on) can restart auto-reconnect after the adapter was off.
    private fun registerAdapterReceiver() {
        if (adapterReceiverRegistered) return
        try {
            context.registerReceiver(adapterReceiver, IntentFilter(BluetoothAdapter.ACTION_STATE_CHANGED))
            adapterReceiverRegistered = true
        } catch (_: Exception) {}
    }

    // Adapter went down with a connection (or connect attempt) in flight: tear it
    // down and tell the page, mirroring a STATE_DISCONNECTED callback.
    private fun handleAdapterDown() {
        if (gatt == null && !connected && connectReqId == null) return
        val addr = deviceAddress
        val req = connectReqId
        connectReqId = null
        closeGatt()
        if (req != null) js.resolve(req, false, errJson(BridgeError.NETWORK, "Bluetooth turned off"))
        else if (addr != null) js.bleDisconnected(addr)
    }

    fun isConnected(address: String): Boolean = connected && address == deviceAddress

    // ---- connection -----------------------------------------------------

    /** [onScreen]: somebody is looking, so a message on the screen makes sense. */
    fun connect(reqId: String, address: String, onScreen: Boolean) {
        closeGatt()
        deviceAddress = address
        connectReqId = reqId
        val adapter = (context.getSystemService(Context.BLUETOOTH_SERVICE) as BluetoothManager).adapter
        if (adapter == null || !adapter.isEnabled) {
            // BT off (or no adapter): connectGatt would just hang with no
            // callback, leaving the JS promise pending forever. Fail fast and
            // prompt, mirroring the requestDevice ("Connect Bluetooth") path.
            connectReqId = null
            if (adapter != null && onScreen) main.post { Toast.makeText(context, "Please turn on Bluetooth", Toast.LENGTH_LONG).show() }
            js.resolve(reqId, false, errJson(BridgeError.INVALID_STATE, "Bluetooth is off"))
            return
        }
        val dev: BluetoothDevice = try {
            adapter.getRemoteDevice(address)
        } catch (e: Exception) {
            connectReqId = null
            js.resolve(reqId, false, errJson(BridgeError.NOT_FOUND, "Invalid device address"))
            return
        }
        registerAdapterReceiver()
        main.post {
            if (connectReqId != reqId) return@post   // canceled meanwhile: nobody would end this link
            try {
                gatt = dev.connectGatt(context, false, gattCallback, BluetoothDevice.TRANSPORT_LE)
            } catch (e: Exception) {
                // Missing BLUETOOTH_CONNECT on Android 12+ throws SecurityException
                // here — report it instead of crashing the main thread.
                val r = connectReqId
                connectReqId = null
                if (r != null) js.resolve(r, false, errJson(BridgeError.SECURITY, "Bluetooth permission not granted"))
            }
        }
    }

    fun disconnect(address: String) {
        if (address == deviceAddress) {
            // A connect still in flight (e.g. a connectGatt that never called
            // back, aborted by the page's reconnect timeout) must have its
            // connect() promise settled too, or it stays pending forever.
            val req = connectReqId
            val wasConnected = connected
            connectReqId = null
            closeGatt()
            if (req != null) js.resolve(req, false, errJson(BridgeError.NETWORK, "Connection aborted"))
            // Closing the GATT often suppresses the STATE_DISCONNECTED callback,
            // so notify the page directly to settle its disconnect promise — also
            // when a cancel lands mid-setup (link up, discovery still pending):
            // the page's disconnect() waits for this event.
            if (req == null || wasConnected) js.bleDisconnected(address)
        }
    }

    // Called from the activity's onDestroy: drop the live GATT and stop listening
    // for adapter state, so a destroyed activity leaks neither the connection nor
    // the receiver.
    fun close() {
        closeGatt()
        if (adapterReceiverRegistered) {
            try { context.unregisterReceiver(adapterReceiver) } catch (_: Exception) {}
            adapterReceiverRegistered = false
        }
    }

    // The page was rebuilt (WebView renderer crash): drop the link it can no
    // longer drive, but keep listening for adapter state.
    fun dropConnection() {
        connectReqId = null
        closeGatt()
    }

    private fun closeGatt() {
        try { gatt?.disconnect() } catch (_: Exception) {}
        try { gatt?.close() } catch (_: Exception) {}
        gatt = null
        connected = false
        clearQueue()
    }

    // ---- operation queue ------------------------------------------------

    // Queue mutations come from two threads (the WebView JS-bridge thread via
    // enqueue, and the GATT callback thread via complete/fail), so all access
    // is synchronized on this manager.
    @Synchronized
    private fun enqueue(reqId: String, op: () -> Unit) {
        opQueue.add(reqId to {
            pendingReqId = reqId
            op()
        })
        drain()
    }

    @Synchronized
    private fun drain() {
        if (opBusy) return
        val (_, op) = opQueue.poll() ?: return
        opBusy = true
        try {
            op()
        } catch (e: Exception) {
            failPending(BridgeError.NETWORK, e.message ?: "operation failed")
        }
    }

    @Synchronized
    private fun completePending(payloadJson: String?) {
        val r = pendingReqId
        pendingReqId = null
        opBusy = false
        if (r != null) js.resolve(r, true, payloadJson)
        drain()
    }

    @Synchronized
    private fun failPending(name: String, message: String) {
        val r = pendingReqId
        pendingReqId = null
        opBusy = false
        if (r != null) js.resolve(r, false, errJson(name, message))
        drain()
    }

    @Synchronized
    private fun clearQueue() {
        // Settle the in-flight op AND every queued-but-unstarted one, so their
        // JS awaits (writeValue/readValue) don't hang forever after a
        // mid-command disconnect.
        pendingReqId?.let { js.resolve(it, false, errJson(BridgeError.NETWORK, "disconnected")) }
        pendingReqId = null
        while (true) {
            val (reqId, _) = opQueue.poll() ?: break
            js.resolve(reqId, false, errJson(BridgeError.NETWORK, "disconnected"))
        }
        opBusy = false
    }

    private fun findChar(serviceUuid: String, charUuid: String): BluetoothGattCharacteristic? {
        val s = gatt?.getService(UUID.fromString(serviceUuid)) ?: return null
        return s.getCharacteristic(UUID.fromString(charUuid))
    }

    // ---- I/O ------------------------------------------------------------

    fun write(reqId: String, serviceUuid: String, charUuid: String, base64: String, withResponse: Boolean) {
        enqueue(reqId) {
            val g = gatt ?: return@enqueue failPending(BridgeError.NETWORK, "not connected")
            val ch = findChar(serviceUuid, charUuid)
                ?: return@enqueue failPending(BridgeError.NOT_FOUND, "characteristic not found")
            val data = Base64.decode(base64, Base64.DEFAULT)
            val type = if (withResponse) BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
                       else BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
            val ok: Boolean = if (Build.VERSION.SDK_INT >= 33) {
                g.writeCharacteristic(ch, data, type) == BluetoothStatusCodes.SUCCESS
            } else {
                @Suppress("DEPRECATION")
                run {
                    ch.writeType = type
                    ch.value = data
                    g.writeCharacteristic(ch)
                }
            }
            if (!ok) failPending(BridgeError.NETWORK, "writeCharacteristic rejected")
            // success arrives in onCharacteristicWrite
        }
    }

    fun read(reqId: String, serviceUuid: String, charUuid: String) {
        enqueue(reqId) {
            val g = gatt ?: return@enqueue failPending(BridgeError.NETWORK, "not connected")
            val ch = findChar(serviceUuid, charUuid)
                ?: return@enqueue failPending(BridgeError.NOT_FOUND, "characteristic not found")
            if (!g.readCharacteristic(ch)) failPending(BridgeError.NETWORK, "readCharacteristic rejected")
        }
    }

    // Subscribing tells the radio (CCCD write); unsubscribing deliberately does
    // not, it only stops the delivery here. An nRF52 radio stores a change of
    // the subscription in its settings file system, and if it happens to be
    // saving contacts at that moment, firmware up to v1.19.0 can lose its
    // settings. See also _connectToDeviceInner in app.js.
    fun setNotifications(reqId: String, serviceUuid: String, charUuid: String, enable: Boolean) {
        enqueue(reqId) {
            val g = gatt ?: return@enqueue failPending(BridgeError.NETWORK, "not connected")
            val ch = findChar(serviceUuid, charUuid)
                ?: return@enqueue failPending(BridgeError.NOT_FOUND, "characteristic not found")
            g.setCharacteristicNotification(ch, enable)
            val cccd = ch.getDescriptor(CCCD_UUID)
            if (cccd == null || !enable) {
                completePending(null)
                return@enqueue
            }
            val value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
            val ok: Boolean = if (Build.VERSION.SDK_INT >= 33) {
                g.writeDescriptor(cccd, value) == BluetoothStatusCodes.SUCCESS
            } else {
                @Suppress("DEPRECATION")
                run {
                    cccd.value = value
                    g.writeDescriptor(cccd)
                }
            }
            if (!ok) failPending(BridgeError.NETWORK, "writeDescriptor rejected")
            // success arrives in onDescriptorWrite
        }
    }

    // ---- GATT callbacks -------------------------------------------------

    // Every connection shares this one callback object. A previous link's late
    // callbacks (its STATE_DISCONNECTED after connect() closed it, a stray
    // onServicesDiscovered) must not be taken for the current attempt — that
    // failed or mis-resolved a fresh connect. `gatt` is assigned on the main
    // thread right after connectGatt() returns, long before its first callback.
    private fun stale(g: BluetoothGatt) = g !== gatt

    private val gattCallback = object : BluetoothGattCallback() {
        override fun onConnectionStateChange(g: BluetoothGatt, status: Int, newState: Int) {
            if (stale(g)) return
            when (newState) {
                BluetoothProfile.STATE_CONNECTED -> {
                    connected = true
                    // Negotiate a larger MTU first, so multi-hundred-byte frames
                    // (e.g. contact records) arrive in one notification instead of
                    // being capped at the 23-byte default. Discovery starts in
                    // onMtuChanged; if the request can't even be issued, start now.
                    main.post {
                        try {
                            if (!g.requestMtu(517)) g.discoverServices()
                        } catch (_: Exception) {
                            try { g.discoverServices() } catch (_: Exception) {}
                        }
                    }
                }
                BluetoothProfile.STATE_DISCONNECTED -> {
                    connected = false
                    val wasConnecting = connectReqId
                    if (wasConnecting != null) {
                        connectReqId = null
                        js.resolve(wasConnecting, false, errJson(BridgeError.NETWORK, "GATT disconnected (status $status)"))
                    } else {
                        deviceAddress?.let { js.bleDisconnected(it) }
                    }
                    clearQueue()
                }
            }
        }

        override fun onMtuChanged(g: BluetoothGatt, mtu: Int, status: Int) {
            if (stale(g)) return
            // Whether or not the larger MTU was granted, proceed to discovery.
            main.post { try { g.discoverServices() } catch (_: Exception) {} }
        }

        override fun onServicesDiscovered(g: BluetoothGatt, status: Int) {
            if (stale(g)) return
            val reqId = connectReqId ?: return
            connectReqId = null
            if (status != BluetoothGatt.GATT_SUCCESS) {
                js.resolve(reqId, false, errJson(BridgeError.NETWORK, "service discovery failed ($status)"))
                return
            }
            val services = JSONObject()
            for (s in g.services) {
                val chars = JSONObject()
                for (c in s.characteristics) chars.put(c.uuid.toString(), c.properties)
                services.put(s.uuid.toString(), chars)
            }
            js.resolve(reqId, true, JSONObject().put("services", services).toString())
        }

        override fun onCharacteristicWrite(g: BluetoothGatt, ch: BluetoothGattCharacteristic, status: Int) {
            if (stale(g)) return
            if (status == BluetoothGatt.GATT_SUCCESS) completePending(null)
            else failPending(BridgeError.NETWORK, "write failed ($status)")
        }

        override fun onDescriptorWrite(g: BluetoothGatt, d: BluetoothGattDescriptor, status: Int) {
            if (stale(g)) return
            if (status == BluetoothGatt.GATT_SUCCESS) completePending(null)
            else failPending(BridgeError.NETWORK, "descriptor write failed ($status)")
        }

        // Read — API < 33
        @Deprecated("Deprecated in Java")
        override fun onCharacteristicRead(g: BluetoothGatt, ch: BluetoothGattCharacteristic, status: Int) {
            if (stale(g)) return
            @Suppress("DEPRECATION")
            handleRead(ch.value, status)
        }

        // Read — API 33+
        override fun onCharacteristicRead(g: BluetoothGatt, ch: BluetoothGattCharacteristic, value: ByteArray, status: Int) {
            if (stale(g)) return
            handleRead(value, status)
        }

        private fun handleRead(value: ByteArray?, status: Int) {
            if (status == BluetoothGatt.GATT_SUCCESS) {
                val b64 = Base64.encodeToString(value ?: ByteArray(0), Base64.NO_WRAP)
                completePending(JSONObject().put("value", b64).toString())
            } else {
                failPending(BridgeError.NETWORK, "read failed ($status)")
            }
        }

        // Notification — API < 33
        @Deprecated("Deprecated in Java")
        override fun onCharacteristicChanged(g: BluetoothGatt, ch: BluetoothGattCharacteristic) {
            if (stale(g)) return
            @Suppress("DEPRECATION")
            handleNotify(ch.service.uuid, ch.uuid, ch.value)
        }

        // Notification — API 33+
        override fun onCharacteristicChanged(g: BluetoothGatt, ch: BluetoothGattCharacteristic, value: ByteArray) {
            if (stale(g)) return
            handleNotify(ch.service.uuid, ch.uuid, value)
        }

        private fun handleNotify(serviceUuid: UUID, charUuid: UUID, value: ByteArray?) {
            val b64 = Base64.encodeToString(value ?: ByteArray(0), Base64.NO_WRAP)
            js.bleNotify(deviceAddress ?: "", serviceUuid.toString(), charUuid.toString(), b64)
        }
    }

    companion object {
        private val CCCD_UUID: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
    }
}
