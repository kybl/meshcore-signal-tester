package cz.kyblsoft.meshcore.signaltester

import android.annotation.SuppressLint
import android.content.Context
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Bundle
import android.os.Looper
import android.os.SystemClock

/**
 * Streams GPS fixes via the framework [LocationManager] (no Google Play
 * Services dependency, works on any device and offline). Fixes are forwarded
 * to JavaScript through [JsApi], each with the time it was measured; the page
 * decides whether a position is recent and exact enough. While the foreground
 * service runs, updates keep arriving with the screen off. Main thread only.
 */
@SuppressLint("MissingPermission")
class LocationHelper(private val context: Context, private val js: JsApi) : LocationListener {

    private val lm = context.getSystemService(Context.LOCATION_SERVICE) as LocationManager
    private var active = false
    private var precise = false   // the running updates were started with the precise permission
    private var lastGps = 0L      // elapsedRealtimeNanos of the last GPS fix

    fun start() {
        val nowPrecise = Permissions.hasPreciseLocation(context)
        if (active) {
            // Android keeps running updates at the precision they were started with.
            if (precise || !nowPrecise) return
            stop()
        }
        try {
            if (!isOn(LocationManager.GPS_PROVIDER) && !isOn(LocationManager.NETWORK_PROVIDER)) {
                // The page tries again after a while.
                js.geoError(2, "Location is turned off on this phone")
                return
            }
            active = true
            precise = nowPrecise
            // The network position (WiFi, cells) only stands in for a GPS that
            // has none, see onLocationChanged. A provider that is turned off
            // now starts reporting when it gets turned on.
            request(LocationManager.GPS_PROVIDER, 1000L)
            request(LocationManager.NETWORK_PROVIDER, 20_000L)
            lastKnown()?.let { emit(it) }
        } catch (e: SecurityException) {
            stop()
            js.geoError(1, "Location permission denied")
        } catch (e: Exception) {
            stop()
            js.geoError(2, e.message ?: "Location error")
        }
    }

    fun stop() {
        if (!active) return
        active = false
        try { lm.removeUpdates(this) } catch (_: Exception) {}
    }

    fun current() {
        val last = lastKnown()
        if (last != null) emit(last) else start()
    }

    // (Some tablets have no GPS, phones without Google services no network position.)
    private fun exists(provider: String) = provider in lm.allProviders
    private fun isOn(provider: String) = exists(provider) && lm.isProviderEnabled(provider)

    private fun request(provider: String, everyMs: Long) {
        if (exists(provider)) lm.requestLocationUpdates(provider, everyMs, 0f, this, Looper.getMainLooper())
    }

    private fun lastKnown(): Location? = try {
        listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)
            .filter { exists(it) }
            .mapNotNull { lm.getLastKnownLocation(it) }
            .filter { isGps(it) || isUsable(it) }
            .maxByOrNull { it.elapsedRealtimeNanos }
    } catch (_: Exception) { null }

    private fun isGps(l: Location) = l.provider == LocationManager.GPS_PROVIDER

    // Cell positions are often hundreds of metres off (underpasses, tunnels):
    // not worth having if there is a GPS. With the approximate permission
    // everything is, and the page is to say so.
    private fun isUsable(l: Location) =
        !precise || !isOn(LocationManager.GPS_PROVIDER) || (l.hasAccuracy() && l.accuracy <= NETWORK_MAX_ERROR_M)

    private fun emit(l: Location) {
        // The time by the phone's own clock. GPS time and network time needn't
        // agree with it, nor with each other.
        val ageMs = (SystemClock.elapsedRealtimeNanos() - l.elapsedRealtimeNanos) / 1_000_000
        js.geoUpdate(l.latitude, l.longitude, if (l.hasAccuracy()) l.accuracy.toDouble() else 0.0,
            System.currentTimeMillis() - ageMs)
    }

    override fun onLocationChanged(location: Location) {
        if (isGps(location)) {
            lastGps = location.elapsedRealtimeNanos
        } else {
            // Mixed with the GPS fixes, these would make the position jump back and forth.
            val gpsIsSilent = location.elapsedRealtimeNanos - lastGps > GPS_SILENT_NS
            if (!gpsIsSilent || !isUsable(location)) return
        }
        emit(location)
    }

    override fun onProviderEnabled(provider: String) {}

    override fun onProviderDisabled(provider: String) {
        if (!active || isOn(LocationManager.GPS_PROVIDER) || isOn(LocationManager.NETWORK_PROVIDER)) return
        stop()
        js.geoError(2, "Location is turned off on this phone")
    }

    @Deprecated("Deprecated in Java")
    override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}

    private companion object {
        const val GPS_SILENT_NS = 20_000_000_000L
        const val NETWORK_MAX_ERROR_M = 100f
    }
}
