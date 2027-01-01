package cz.kyblsoft.meshcore.signaltester

import android.os.SystemClock
import android.util.Base64
import java.net.DatagramPacket
import java.net.InetAddress
import java.net.MulticastSocket
import java.net.NetworkInterface

/**
 * Asks everybody in the local networks of this phone a question (multicast DNS)
 * and passes the answers on to the page, which knows what they mean (see
 * radio-finder.js): that is how radios are found without their IP address.
 *
 * Android has a service for it, NsdManager. Up to Android 13, however, it looks
 * up only one radio at a time, and one that has just gone it waits for forever:
 * no other is found then until the app is started again.
 */
object NetworkQuery {

    private const val PORT = 5353
    private const val LISTEN_MS = 2000L

    fun ask(base64: String, js: JsApi) {
        val t = Thread {
            try {
                val question = Base64.decode(base64, Base64.DEFAULT)
                val everybody = InetAddress.getByAddress(byteArrayOf(224.toByte(), 0, 0, 251.toByte()))
                // The socket gets a port of its own, so the answers come only to us,
                // and no permission to receive multicast is needed.
                MulticastSocket().use { socket ->
                    socket.timeToLive = 255
                    for (network in NetworkInterface.getNetworkInterfaces()) {
                        try {
                            // The WiFi the phone is in, its own hotspot, a cable; not mobile data or a VPN.
                            if (!network.isUp || network.isLoopback || network.isPointToPoint || !network.supportsMulticast()) continue
                            socket.networkInterface = network
                            socket.send(DatagramPacket(question, question.size, everybody, PORT))
                        } catch (_: Exception) {}   // the others may still work
                    }
                    val end = SystemClock.elapsedRealtime() + LISTEN_MS
                    val buffer = ByteArray(9000)
                    while (true) {
                        val left = end - SystemClock.elapsedRealtime()
                        if (left <= 0) break
                        socket.soTimeout = left.toInt()
                        val answer = DatagramPacket(buffer, buffer.size)
                        socket.receive(answer)
                        js.networkAnswer(answer.address.hostAddress ?: continue,
                            Base64.encodeToString(buffer.copyOf(answer.length), Base64.NO_WRAP))
                    }
                }
            } catch (_: Exception) {
                // Time is up, or there is no network.
            }
        }
        t.isDaemon = true
        t.start()
    }
}
