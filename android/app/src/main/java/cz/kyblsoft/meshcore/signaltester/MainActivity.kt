package cz.kyblsoft.meshcore.signaltester

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothManager
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanRecord
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.location.LocationManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.ParcelUuid
import android.os.PowerManager
import android.os.SystemClock
import android.provider.DocumentsContract
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.GeolocationPermissions
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.widget.ArrayAdapter
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.location.LocationManagerCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.Locale

// Human-readable byte size in SI (decimal, base-1000) units — B, kB, MB, GB —
// as requested for the "file saved" toast (not binary KiB/MiB). One decimal
// place from kB up; whole bytes below 1 kB.
internal fun formatBytesSI(bytes: Int): String {
    if (bytes < 1000) return "$bytes B"
    val units = arrayOf("kB", "MB", "GB", "TB")
    var value = bytes.toDouble() / 1000.0
    var i = 0
    while (value >= 1000.0 && i < units.size - 1) { value /= 1000.0; i++ }
    return String.format(Locale.US, "%.1f %s", value, units[i])
}

class MainActivity : AppCompatActivity() {

    lateinit var ble: BleManager
        private set
    lateinit var serial: SerialManager
        private set
    lateinit var wifi: TcpManager
        private set
    lateinit var location: LocationHelper
        private set

    private lateinit var webView: WebView
    // Holds the WebView, which fills it edge-to-edge; the system-bar / cutout
    // insets are NOT applied as padding here — they're pushed into the page as
    // CSS variables instead (see the insets listener in onCreate).
    private lateinit var pageFrame: PageFrame
    lateinit var jsApi: JsApi
        private set

    // Latest window insets as a JS snippet setting --inset-* CSS variables.
    // Kept so it can be re-applied after every page (re)load — the inline
    // styles it sets live in the DOM and vanish with it.
    private var insetsJs: String? = null

    private fun pushInsetsToPage() {
        insetsJs?.let { webView.evaluateJavascript(it, null) }
    }

    private val appUrl = "https://appassets.androidplatform.net/assets/www/index.html"

    val main = Handler(Looper.getMainLooper())

    companion object {
        // Each warning is shown at most once per process lifetime.
        private var batteryCheckShown = false

        // Name the user picked for an export whose data is staged in the cache
        // dir while the SAF "Save as" dialog is open (see saveCsvLauncher).
        private const val PREF_PENDING_CSV_NAME = "pendingCsvName"
        // A staged import is handed to the page as one string; beyond this the
        // copies risk running the app out of memory.
        private const val MAX_STAGED_IMPORT_BYTES = 40L * 1000 * 1000
        // From here on a picked file rather goes another way (see handOverPickedFiles).
        private const val BIG_IMPORT_BYTES = 10L * 1000 * 1000
    }

    // ---- scanning state (one picker at a time) ----
    private var scanCallback: ScanCallback? = null
    // Says after a while that nothing has been found yet.
    private var scanHintRunnable: Runnable? = null
    // Bluetooth turned off and on (see startScanDialog).
    private var scanReceiver: BroadcastReceiver? = null
    private var pickerDialog: AlertDialog? = null
    private var pickerResolved = false
    private val foundAddrs = ArrayList<String>()
    private val foundNames = ArrayList<String>()

    // Mirrors the web app's "Packet position from" map setting (via
    // ScreenBridge.setWantsPhoneLocation): when packets are geotagged from the
    // MeshCore device's own GPS, the connect flow must not demand the phone's
    // location permission. Written from a WebView binder thread, read on main.
    @Volatile var wantsPhoneLocation: Boolean = true

    private var _onPermsResult: ((Map<String, Boolean>) -> Unit)? = null

    // The connect-flow permission prompt. The decision (connect or fail, start
    // the service, start GPS) is made by ensureConnectPermissions from the
    // permissions actually held afterwards — not from "was everything in the
    // request granted", which made a declined OPTIONAL permission (e.g.
    // notifications) fail a Bluetooth connect.
    private val requestPerms = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { result ->
        val cb = _onPermsResult
        _onPermsResult = null
        cb?.invoke(result)
    }

    // The map's "Enable location" button. Separate from requestPerms (the
    // connect flow) because enabling the map location must NOT start the
    // foreground service — viewing your own position shouldn't pin a
    // notification; the service starts when you actually connect to a device.
    private var _onLocationPermResult: (() -> Unit)? = null
    private val requestLocationPerm = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) {
        _onLocationPermResult?.invoke()   // runs whether granted or not — location.start() then streams or reports the denial back to JS
        _onLocationPermResult = null
    }

    // HTML5 fullscreen (the 3D map "fullscreen" button). When the page calls
    // Element.requestFullscreen(), the WebView routes it through
    // onShowCustomView; we host that view on top of the WebView.
    private var customView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null

    // File picker for CSV import — result wired to the pending WebView callback
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private val openFileLauncher = registerForActivityResult(
        ActivityResultContracts.OpenDocument()
    ) { uri: Uri? ->
        handOverPickedFiles(if (uri != null) listOf(uri) else emptyList())
    }

    // Multi-file variant, used when the page's <input> has the `multiple`
    // attribute (FileChooserParams.MODE_OPEN_MULTIPLE). The single-file launcher
    // above ignores that mode, so without this the CSV import could only ever
    // receive one file regardless of the HTML.
    private val openMultipleFilesLauncher = registerForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments()
    ) { uris: List<Uri> ->
        handOverPickedFiles(uris)
    }

    // The picked CSV files are read HERE, natively, and handed to the page
    // (stageOrphanImport → FilesBridge.takePendingImport) — not given to the
    // WebView's <input>. The WebView reads a content:// file trusting the size
    // the provider reports, and some providers report 0 for a file that isn't
    // empty: on Xiaomi a CSV saved by our own export showed as "0 B" in the
    // picker (the media database's size was never updated, the file on disk
    // was fine) and imported nothing. A stream read goes to the real end of
    // the file. The <input>'s callback is still settled (with no files), so
    // the WebView isn't left waiting.
    //
    // Only with a big file, whose text would fill the app's memory several times
    // over on this way, they go to the <input>, if the sizes reported are true.
    private fun handOverPickedFiles(uris: List<Uri>) {
        val cb = fileChooserCallback
        fileChooserCallback = null
        Thread {   // (a provider may take its time to answer)
            val sizes = uris.map { sizeOf(it) ?: 0L }
            val toInput = cb != null && sizes.any { it > BIG_IMPORT_BYTES } && sizes == uris.map {
                try { contentResolver.openFileDescriptor(it, "r")?.use { f -> f.statSize } } catch (e: Exception) { null }
            }
            runOnUiThread {
                cb?.onReceiveValue(if (toInput) uris.toTypedArray() else null)
                if (!toInput && uris.isNotEmpty()) stageOrphanImport(uris)
            }
        }.start()
    }

    // Read the picked files now (the URI grant is valid for this result) into
    // the cache, and let the page take them (FilesBridge.takePendingImport):
    // at once if it is up, else once it has started — the result may also
    // arrive at a NEW instance of this activity, after the system destroyed
    // the old one while the picker was open (MIUI/HyperOS do this eagerly).
    private val pendingImportDir get() = File(cacheDir, "pending-import")
    private fun stageOrphanImport(uris: List<Uri>) {
        Thread {
            var staged = 0
            try {
                val dir = pendingImportDir.apply { mkdirs() }
                uris.forEachIndexed { i, uri ->
                    val name = (displayNameOf(uri) ?: "import-$i.csv").replace('/', '_')
                    // Write under a .part name and rename when complete: the
                    // page may ask for staged files while this copy still runs.
                    val done = File(dir, "%03d-%s".format(Locale.US, i, name))
                    val part = File(dir, done.name + ".part")
                    contentResolver.openInputStream(uri)?.use { input ->
                        part.outputStream().use { input.copyTo(it) }
                        if (part.renameTo(done)) staged++ else part.delete()
                    }
                }
            } catch (e: Throwable) {
                runOnUiThread { Toast.makeText(this, "Import failed: ${e.message}", Toast.LENGTH_LONG).show() }
            }
            if (staged > 0) runOnUiThread {
                // Page already up → import now; otherwise its startup takes them.
                if (::webView.isInitialized)
                    webView.evaluateJavascript("window.__mcApp && window.__mcApp._takeNativeImports && window.__mcApp._takeNativeImports()", null)
            }
        }.start()
    }

    // Hand ONE staged file to the page as JSON {name, text} ("" when none
    // is left) — one per call keeps the in-memory copies to a single file.
    // The file is deleted before it is handed over, so a crash while the page
    // parses it can't make it come back on every start. Files that are too
    // big, or were staged long ago (an import the page never took), are
    // dropped with a message.
    fun takePendingImportJson(): String {
        while (true) {
            val f = pendingImportDir.listFiles { x -> !x.name.endsWith(".part") }
                ?.minByOrNull { it.name } ?: return ""
            val name = f.name.substring(4)
            try {
                if (System.currentTimeMillis() - f.lastModified() > 15 * 60_000L) { f.delete(); continue }
                if (f.length() > MAX_STAGED_IMPORT_BYTES) {
                    f.delete()
                    runOnUiThread { Toast.makeText(this, "Import of $name failed: it has more than 40 MB. Please try again, or split it.", Toast.LENGTH_LONG).show() }
                    continue
                }
                val text = f.readText(Charsets.UTF_8)
                f.delete()
                return JSONObject().put("name", name).put("text", text).toString()
            } catch (e: Throwable) {
                f.delete()
                runOnUiThread { Toast.makeText(this, "Import of $name failed: ${e.message}", Toast.LENGTH_LONG).show() }
            }
        }
    }

    // File picker for CSV export — shows "Save as" dialog via SAF.
    //
    // The CSV is staged in a cache file, NOT held in a field of this activity:
    // the picker is another app, and while it is open the system may destroy
    // this activity or kill the whole process (MIUI/HyperOS do so eagerly,
    // more so with a large capture in memory). The result is then delivered
    // to a NEW instance — where a field would be null, so nothing was written
    // and the document the picker had already created stayed at 0 bytes,
    // silently. A file survives both, and streaming it also avoids a second
    // full in-memory copy of a large export.
    private val pendingCsvFile get() = File(cacheDir, "pending-export.csv")
    private val saveCsvLauncher = registerForActivityResult(
        ActivityResultContracts.CreateDocument("text/csv")
    ) { uri: Uri? ->
        val staged = pendingCsvFile
        val suggested = prefs().getString(PREF_PENDING_CSV_NAME, null)
        prefs().edit().remove(PREF_PENDING_CSV_NAME).apply()
        if (uri == null) { staged.delete(); return@registerForActivityResult }   // cancelled
        // Copy off the main thread — a large export would otherwise freeze the UI.
        Thread {
            var saved = false
            var written = false   // (from here on what was in the file is gone)
            val msg = try {
                if (!staged.exists()) throw IOException("the export data was lost — please export again")
                val size = staged.length()
                // "wt" truncates, so overwriting an existing, longer file can't
                // leave its old tail behind; not every provider supports it.
                val out = (try { contentResolver.openOutputStream(uri, "wt") } catch (_: Exception) { null })
                    ?: contentResolver.openOutputStream(uri)
                    ?: throw IOException("cannot open the file for writing")
                written = true
                out.use { o -> staged.inputStream().use { it.copyTo(o) } }
                saved = true
                "File ${displayNameOf(uri) ?: suggested} saved (${formatBytesSI(size.toInt())})."
            } catch (e: Throwable) {
                // Don't leave an empty / partial file behind looking like a save.
                // (An older one that was to be overwritten stays.)
                try { if (written || isEmpty(uri)) DocumentsContract.deleteDocument(contentResolver, uri) } catch (_: Throwable) {}
                "Save failed: ${e.message}"
            } finally {
                staged.delete()
            }
            runOnUiThread {
                Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
                // Tell the page the capture is saved (disarms its unsaved-data
                // guard). Only on success; a cancel or failure leaves it armed.
                if (saved && ::webView.isInitialized)
                    webView.evaluateJavascript("window.__mcApp && window.__mcApp._onNativeExportSaved && window.__mcApp._onNativeExportSaved()", null)
            }
        }.start()
    }

    // Called on the JS bridge thread (not main): write the export to the
    // staging file before the picker opens.
    fun stageCsvExport(content: String) {
        pendingCsvFile.writeText(content, Charsets.UTF_8)
    }

    // Hide/show the system bars while an HTML element is in fullscreen. The
    // window stays edge-to-edge (decorFitsSystemWindows = false, set once in
    // onCreate); hiding the bars makes the WebView's system-bar insets collapse
    // to zero, so its padding goes away and it fills the whole screen.
    private fun setImmersiveFullscreen(on: Boolean) {
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        if (on) {
            controller.hide(WindowInsetsCompat.Type.systemBars())
            controller.systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
    }

    // The CSV has already been staged by stageCsvExport.
    fun launchCsvSavePicker(filename: String) {
        prefs().edit().putString(PREF_PENDING_CSV_NAME, filename).apply()
        try { saveCsvLauncher.launch(filename) } catch (_: ActivityNotFoundException) { noFilePicker() }
    }

    // It is an app of the system's, which can be turned off.
    private fun noFilePicker() =
        Toast.makeText(this, "Please enable the system app \"Files\" first (in Settings > Apps).", Toast.LENGTH_LONG).show()

    // Best-effort human-readable name for a SAF document Uri (the user may have
    // renamed the file in the dialog), falling back to the last path segment.
    private fun displayNameOf(uri: Uri): String? = try {
        contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)
            ?.use { c -> if (c.moveToFirst()) c.getString(0) else null }
            ?: uri.lastPathSegment
    } catch (e: Exception) { uri.lastPathSegment }

    // In bytes, as its provider says (which may be wrong), null if it doesn't.
    private fun sizeOf(uri: Uri): Long? = try {
        contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.SIZE), null, null, null)
            ?.use { c -> if (c.moveToFirst() && !c.isNull(0)) c.getLong(0) else null }
    } catch (e: Exception) { null }

    private fun isEmpty(uri: Uri): Boolean = try {
        contentResolver.openInputStream(uri)?.use { it.read() } == -1
    } catch (e: Exception) { false }

    // A WebView from version 139 on keeps the field the user is typing in above
    // the keyboard. An older one (138 is the last for Android 8 and 9) doesn't.
    private val webViewKnowsKeyboard by lazy {
        (WebView.getCurrentWebViewPackage()?.versionName?.substringBefore('.')?.toIntOrNull() ?: 0) >= 139
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // A fresh start (not a recreation that may be about to receive a
        // picker result): staged imports from an earlier run are stale.
        if (savedInstanceState == null) pendingImportDir.deleteRecursively()

        webView = WebView(this)
        // True edge-to-edge: the WebView fills the whole window, including behind
        // the (transparent) status and navigation bars. We deliberately do NOT pad
        // the container with the system-bar insets — instead the web app pads its
        // own content so the page background bleeds under the bars while its
        // content (header, footer) stays clear of them. The page CANNOT rely on
        // CSS env(safe-area-inset-*) for that: Android's WebView resolves those
        // to 0 (observed on WebView 118 during F-Droid review — the header
        // rendered under the clock). So the real inset values are pushed into
        // the page as CSS variables from the insets listener below, and the
        // stylesheet reads var(--inset-*) with env() as the browser fallback.
        // Status-bar icon colour is driven via ScreenBridge.setLightSystemBars.
        pageFrame = PageFrame(this) { jsApi.pageShown(it) }
        pageFrame.addView(
            webView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            )
        )
        WindowCompat.setDecorFitsSystemWindows(window, false)
        // Transparent bars so the page shows through them instead of the dark
        // window background (on Android 15 these are ignored — bars are already
        // transparent in edge-to-edge — but this keeps older versions consistent).
        window.statusBarColor = android.graphics.Color.TRANSPARENT
        window.navigationBarColor = android.graphics.Color.TRANSPARENT
        // Feed the system-bar + cutout insets to the page as CSS variables (see
        // the comment above). Re-fires on rotation and when immersive fullscreen
        // hides the bars (insets collapse to 0 → page fills the whole screen).
        // Not consumed, so a WebView whose env() DOES work stays consistent too.
        androidx.core.view.ViewCompat.setOnApplyWindowInsetsListener(pageFrame) { _, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            // The window is as high as the screen, so the keyboard would cover the
            // end of the page, out of reach: let the page end above it.
            val keyboard = if (webViewKnowsKeyboard) 0 else insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            (webView.layoutParams as FrameLayout.LayoutParams).let {
                if (it.bottomMargin != keyboard) { it.bottomMargin = keyboard; webView.layoutParams = it }
            }
            val bottom = if (keyboard > 0) 0 else bars.bottom
            val d = resources.displayMetrics.density
            fun cssPx(px: Int) = kotlin.math.ceil(px / d).toInt()
            insetsJs = "document.documentElement.style.setProperty('--inset-top','${cssPx(bars.top)}px');" +
                "document.documentElement.style.setProperty('--inset-right','${cssPx(bars.right)}px');" +
                "document.documentElement.style.setProperty('--inset-bottom','${cssPx(bottom)}px');" +
                "document.documentElement.style.setProperty('--inset-left','${cssPx(bars.left)}px');"
            pushInsetsToPage()
            insets
        }
        setContentView(pageFrame)

        jsApi = JsApi(webView)
        ble = BleManager(applicationContext, jsApi)
        serial = SerialManager(applicationContext, jsApi)
        wifi = TcpManager(applicationContext, jsApi)
        location = LocationHelper(applicationContext, jsApi)

        configureWebView()
        webView.loadUrl(appUrl)
        wireBackHandler()

        // Permissions are requested lazily at BLE connect time.
    }

    // Build (or rebuild) this WebView's settings, JS bridges and clients.
    // Extracted from onCreate so the exact same configuration can be reapplied
    // to a freshly constructed WebView after the renderer process dies — see
    // onRenderProcessGone and recreateWebView.
    private fun configureWebView() {
        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            cacheMode = android.webkit.WebSettings.LOAD_DEFAULT
        }

        webView.addJavascriptInterface(BleBridge(this), "AndroidBle")
        webView.addJavascriptInterface(SerialBridge(this), "AndroidSerial")
        webView.addJavascriptInterface(WifiBridge(this), "AndroidWifi")
        webView.addJavascriptInterface(GeoBridge(this), "AndroidGeo")
        webView.addJavascriptInterface(FilesBridge(this), "AndroidFiles")
        webView.addJavascriptInterface(ScreenBridge(this), "AndroidScreen")

        // Serve bundled assets from a secure origin so remote map tiles load
        // into WebGL correctly (a real Origin header is sent).
        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView.webViewClient = object : WebViewClientCompat() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                return assetLoader.shouldInterceptRequest(request.url)
            }

            // The --inset-* CSS variables are inline DOM state — re-apply them
            // after every (re)load, or the header sits under the status bar
            // again until the next insets change.
            override fun onPageFinished(view: WebView, url: String) {
                super.onPageFinished(view, url)
                pushInsetsToPage()
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                if (url.host == "appassets.androidplatform.net") return false
                // Open any external link in the system browser.
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, url))
                    true
                } catch (e: Exception) {
                    false
                }
            }

            // The renderer process was torn down (almost always the OS reclaiming
            // memory while the app was in the background, occasionally a real
            // crash). Returning false here would let the system kill our whole
            // process; instead we claim the event and rebuild the WebView so the
            // user gets the app back instead of a frozen blank screen.
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (view !== webView) return true
                android.util.Log.w("MeshWeb", "WebView renderer gone (didCrash=${detail.didCrash()}); rebuilding")
                recreateWebView()
                return true
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                android.util.Log.d("MeshWeb", "${m.message()} (${m.sourceId()}:${m.lineNumber()})")
                return true
            }

            // Auto-grant WebView's built-in geolocation permission. This is a
            // belt-and-suspenders fallback in case the JS-level polyfill that
            // replaces navigator.geolocation fails for any reason. The real
            // location work happens in LocationHelper via the native bridge.
            override fun onGeolocationPermissionsShowPrompt(
                origin: String,
                callback: GeolocationPermissions.Callback
            ) {
                callback.invoke(origin, true, false)
            }

            // window.prompt() (used for the WiFi IP:port input) needs an explicit
            // handler in a WebView, otherwise it silently returns null on many
            // devices. Show a simple input dialog.
            override fun onJsPrompt(
                view: WebView?,
                url: String?,
                message: String?,
                defaultValue: String?,
                result: android.webkit.JsPromptResult
            ): Boolean {
                val input = android.widget.EditText(this@MainActivity).apply {
                    setText(defaultValue ?: "")
                    setSingleLine(true)
                }
                AlertDialog.Builder(this@MainActivity)
                    .setMessage(message)
                    .setView(input)
                    .setPositiveButton("OK") { _, _ -> result.confirm(input.text.toString()) }
                    .setNegativeButton("Cancel") { _, _ -> result.cancel() }
                    .setOnCancelListener { result.cancel() }
                    .show()
                return true
            }

            // alert()/confirm() without a handler render as a bare WebView dialog
            // headed 'The page at "https://appassets.androidplatform.net" says:',
            // which reads like something is broken. Native dialogs instead, same
            // pattern as onJsPrompt above.
            override fun onJsAlert(
                view: WebView?,
                url: String?,
                message: String?,
                result: android.webkit.JsResult
            ): Boolean {
                AlertDialog.Builder(this@MainActivity)
                    .setMessage(message)
                    .setPositiveButton("OK") { _, _ -> result.confirm() }
                    .setOnCancelListener { result.confirm() }   // dismiss == acknowledged
                    .show()
                return true
            }

            override fun onJsConfirm(
                view: WebView?,
                url: String?,
                message: String?,
                result: android.webkit.JsResult
            ): Boolean {
                AlertDialog.Builder(this@MainActivity)
                    .setMessage(message)
                    .setPositiveButton("OK") { _, _ -> result.confirm() }
                    .setNegativeButton("Cancel") { _, _ -> result.cancel() }
                    .setCancelable(false)   // a tap beside the question is no answer
                    .show()
                return true
            }

            // HTML5 Fullscreen API support. Without these the page's
            // requestFullscreen() silently does nothing in a WebView, so the
            // 3D map "fullscreen" button appeared dead on Android.
            override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                if (customView != null) {   // already in fullscreen — refuse the new one
                    callback.onCustomViewHidden()
                    return
                }
                customView = view
                customViewCallback = callback
                pageFrame.addView(
                    view,
                    FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                    )
                )
                // INVISIBLE (not GONE): the custom view covers the WebView, but
                // keeping it laid out preserves its scroll position. GONE drops it
                // from layout (0 height), which resets the page scroll to the top.
                webView.visibility = View.INVISIBLE
                setImmersiveFullscreen(true)
            }

            override fun onHideCustomView() {
                val view = customView ?: return
                pageFrame.removeView(view)
                customView = null
                webView.visibility = View.VISIBLE
                setImmersiveFullscreen(false)
                // The page scroll is restored on the JS side (fullscreenchange),
                // since the document scroll lives in Blink, not webView.scrollY.
                customViewCallback?.onCustomViewHidden()
                customViewCallback = null
            }

            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams
            ): Boolean {
                // Cancel any previous pending callback to avoid leaking it.
                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = filePathCallback
                // A CSV that came by mail or from a cloud often goes by another type.
                val mimeTypes = arrayOf("text/csv", "text/comma-separated-values", "text/*",
                    "application/csv", "application/vnd.ms-excel", "application/octet-stream")
                try {
                    if (fileChooserParams.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                        openMultipleFilesLauncher.launch(mimeTypes)
                    } else {
                        openFileLauncher.launch(mimeTypes)
                    }
                } catch (_: ActivityNotFoundException) {
                    noFilePicker()
                    fileChooserCallback = null   // (the WebView answers it itself now)
                    return false
                }
                return true
            }
        }
    }

    // Registered once from onCreate. The callback reads the current webView
    // field each time it fires, so it keeps working after a WebView rebuild.
    private fun wireBackHandler() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // Leave HTML5 fullscreen first if the map is maximised. Asking the
                // page to exit keeps document.fullscreenElement in sync and fires
                // onHideCustomView to tear down our overlay.
                if (customView != null) {
                    webView.evaluateJavascript(
                        "document.exitFullscreen && document.exitFullscreen()", null
                    )
                    return
                }
                // Let the web app close an open overlay (help / settings) first;
                // only leave the app when nothing was open to dismiss.
                webView.evaluateJavascript(
                    "(typeof window.__mcHandleBack==='function' && window.__mcHandleBack())===true"
                ) { result ->
                    if (result == "true") return@evaluateJavascript
                    if (webView.canGoBack()) webView.goBack() else moveTaskToBack(true)
                }
            }
        })
    }

    // Replace a dead WebView with a fresh one and reload the app. Called when
    // the renderer process is gone (see onRenderProcessGone). The page starts
    // over, but takes up the stored capture and connects to the radio again
    // (see _chooseSession and _resumeCapture in app.js). The managers keep
    // their JsApi reference; only its target WebView is rebound.
    private fun recreateWebView() {
        (webView.parent as? ViewGroup)?.removeView(webView)
        webView.destroy()
        // The rebuilt page starts disconnected and knows nothing of the old
        // page's links: close them (a kept BLE link stops the radio
        // advertising, so it couldn't be found again), and release the
        // keep-screen-on flag, which the new page re-acquires when it connects.
        // The capture goes on, though: once stopped, it couldn't be started
        // again with the screen off (Android 12+ refuses that). A page that has
        // nothing to connect to ends it itself.
        try { ble.dropConnection() } catch (_: Exception) {}
        try { serial.dropConnection() } catch (_: Exception) {}
        try { wifi.close() } catch (_: Exception) {}
        // What the old page has asked the user for is of no use to the new one: a
        // radio picked now wouldn't be connected. Only files are: without the
        // callback of the old page's <input> they wait for the new page.
        _onPermsResult = null
        endSearch()
        pickerResolved = true
        pickerDialog?.dismiss()
        pickerDialog = null
        fileChooserCallback = null
        window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        // Drop any lingering HTML5-fullscreen overlay left over from the old page,
        // and undo its immersive mode — onHideCustomView never runs for a dead
        // renderer, so the system bars would otherwise stay hidden (and the
        // page insets at 0) in the rebuilt app.
        customView?.let {
            pageFrame.removeView(it)
            setImmersiveFullscreen(false)
        }
        customView = null
        customViewCallback = null

        webView = WebView(this)
        // Re-insert into the edge-to-edge container (fills the window; the page
        // gets the insets as --inset-* CSS variables from the insets listener).
        pageFrame.addView(
            webView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            )
        )
        jsApi.rebind(webView)
        configureWebView()
        // ?recover tells the page this is a crash rebuild (not a fresh launch),
        // so it goes on with the just-crashed session instead of starting clean —
        // unless that keeps happening: it gets the number in the last 10 minutes.
        val now = SystemClock.elapsedRealtime()
        pageDeaths.removeAll { now - it > 10 * 60_000L }
        pageDeaths.add(now)
        webView.loadUrl("$appUrl?recover=${pageDeaths.size}")
    }

    private val pageDeaths = mutableListOf<Long>()

    override fun onDestroy() {
        endSearch()
        location.stop()
        MeshcoreService.stop(this)
        // Close the live radio connections and unregister the managers' receivers
        // before tearing down the WebView, so a destroyed activity doesn't leak
        // the GATT / serial port / TCP socket or the adapter/USB receivers. Each
        // is guarded so one failure doesn't skip the rest.
        try { ble.close() } catch (_: Exception) {}
        try { serial.cleanup() } catch (_: Exception) {}
        try { wifi.close() } catch (_: Exception) {}
        webView.destroy()
        super.onDestroy()
    }

    // ---- capture --------------------------------------------------------

    /** Is the page on the screen? (May be called from any thread.) */
    val isPageShown get() = pageFrame.shown

    // From the first attempt to connect until the page has settled as
    // disconnected (ScreenBridge.stopCapture), the service keeps the process
    // running, and the page is kept awake.
    fun startCapture() {
        // Refused when the app isn't on the screen and the service isn't running yet.
        try { MeshcoreService.start(this) } catch (_: IllegalStateException) {}
        pageFrame.keepAwake = true
    }

    fun stopCapture() {
        MeshcoreService.stop(this)
        pageFrame.keepAwake = false
    }

    // ---- permission gate (called at connect/scan time) ------------------

    fun hasLocationPermission(): Boolean = Permissions.hasLocation(this)

    // Location-only permission request for the map's "Enable location" button.
    // Deliberately does not start the foreground service (see requestLocationPerm).
    fun ensureLocationPermission(onResult: () -> Unit) {
        if (hasLocationPermission()) { onResult(); return }
        _onLocationPermResult = onResult
        requestLocationPerm.launch(arrayOf(
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION
        ))
    }

    // The same button when only the approximate location is allowed.
    fun askPreciseLocation(onResult: () -> Unit) {
        val precise = Manifest.permission.ACCESS_FINE_LOCATION
        if (Permissions.isHeld(this, precise)) { onResult(); return }
        _onLocationPermResult = {
            maybePromptAppSettings(listOf(precise))
            onResult()
        }
        requestLocationPerm.launch(arrayOf(precise, Manifest.permission.ACCESS_COARSE_LOCATION))
    }

    fun startLocation() {
        location.start()
        // Allowed only now, with a capture already running: its service must
        // learn of it, or there are no positions once the app is off the screen.
        if (hasLocationPermission()) MeshcoreService.locationAllowed(this)
    }

    fun ensureConnectPermissions(
        includeBluetooth: Boolean = true,
        startsCapture: Boolean = true,
        onDenied: (() -> Unit)? = null,
        onGranted: () -> Unit
    ) {
        fun missing(perms: List<String>) = perms.filter { !Permissions.isHeld(this, it) }
        val required = Permissions.requiredToConnect(includeBluetooth)
        // Optional permissions aren't asked for again once refused: after a
        // decline the system either re-prompts on every connect or (once
        // permanently denied) silently refuses — neither may nag the user or
        // block them. The page's "no position" note / "Enable location" button
        // covers a later change of mind. One that was allowed "only this time",
        // or that Android took back after months without use, is asked for again.
        val optional = Permissions.optionalForSession(wantsPhoneLocation)
        optional.filter { Permissions.isHeld(this, it) }.forEach { setPermissionRefused(it, false) }
        val toAsk = (missing(required) + missing(optional).filter { !wasPermissionRefused(it) }).distinct()

        val proceed = {
            if (startsCapture) startCapture()
            if (hasLocationPermission()) jsApi.locationPermissionGranted()
            onGranted()
        }
        if (toAsk.isEmpty()) {
            proceed()   // required ones are all held (else they'd be in toAsk)
            return
        }
        // A second request launched while the first dialog is still up must not
        // orphan the first caller (its JS connect() would never settle): chain
        // both — each decides from the permissions actually held afterwards.
        val previous = _onPermsResult
        _onPermsResult = { result ->
            previous?.invoke(result)
            // An empty result (request cancelled, e.g. by a configuration
            // change) or a superseded request is no refusal.
            toAsk.filter { result[it] == false }.forEach { setPermissionRefused(it, true) }
            val stillMissing = missing(required)
            if (stillMissing.isEmpty()) {
                proceed()
            } else {
                // Guide the user to Settings if a REQUIRED permission is
                // permanently denied (no prompt will appear again), then reject.
                maybePromptAppSettings(stillMissing)
                onDenied?.invoke()
            }
        }
        requestPerms.launch(toAsk.toTypedArray())
    }

    // (Versions 1.3.2–1.3.4 had "asked:" keys, set for allowed ones too.)
    private fun wasPermissionRefused(perm: String) = prefs().getBoolean("refused:$perm", false)
    private fun setPermissionRefused(perm: String, refused: Boolean) {
        if (wasPermissionRefused(perm) != refused) prefs().edit().putBoolean("refused:$perm", refused).apply()
    }

    // After a denial, if every still-missing permission is permanently denied
    // (the system will no longer show a prompt), surface a Toast and open the
    // app's settings screen so the user isn't stuck. Best-effort and defensive.
    private fun maybePromptAppSettings(perms: List<String>) {
        val stillMissing = perms.filter { !Permissions.isHeld(this, it) }
        if (stillMissing.isEmpty()) return
        val permanentlyDenied = stillMissing.all {
            !ActivityCompat.shouldShowRequestPermissionRationale(this, it)
        }
        if (!permanentlyDenied) return
        Toast.makeText(this, "Permission required — enable it in Settings", Toast.LENGTH_LONG).show()
        try {
            startActivity(Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:$packageName")
            ))
        } catch (_: Exception) {}
    }

    // ---- device picker (called from BleBridge) --------------------------

    fun requestDevice(reqId: String, filtersJson: String) {
        val filter = parseFilters(filtersJson)
        main.post {
            ensureConnectPermissions(
                startsCapture = false,   // connecting to the picked radio does (BleBridge.connect)
                onDenied = {
                    jsApi.resolve(reqId, false, errJson(BridgeError.SECURITY, "Bluetooth permission not granted"))
                }
            ) { startScanDialog(reqId, filter) }
        }
    }

    // ---- USB serial picker (called from SerialBridge) -------------------

    fun requestSerialPort(reqId: String) {
        val drivers = serial.availableDrivers()
        if (drivers.isEmpty()) {
            Toast.makeText(
                this,
                "No USB serial device found. Plug in your device and tap Connect USB again.",
                Toast.LENGTH_LONG
            ).show()
            jsApi.resolve(reqId, false, errJson(BridgeError.NOT_FOUND,"No USB serial devices found"))
            return
        }
        // A single device goes straight to the system USB permission prompt;
        // multiple devices get a chooser first.
        if (drivers.size == 1) {
            serial.requestPermission(reqId, drivers[0])
            return
        }
        val labels = drivers.map { serial.deviceLabel(it.device) }.toTypedArray()
        AlertDialog.Builder(this)
            .setTitle("Select USB device")
            .setItems(labels) { _, which -> serial.requestPermission(reqId, drivers[which]) }
            .setNegativeButton("Cancel") { _, _ ->
                jsApi.resolve(reqId, false, errJson(BridgeError.NOT_FOUND,"User cancelled device selection"))
            }
            .setOnCancelListener {
                jsApi.resolve(reqId, false, errJson(BridgeError.NOT_FOUND,"User cancelled device selection"))
            }
            .show()
    }

    @SuppressLint("MissingPermission")
    private fun startScanDialog(reqId: String, filter: DeviceFilter) {
        if (Build.VERSION.SDK_INT >= 31 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_SCAN)
            != PackageManager.PERMISSION_GRANTED
        ) {
            jsApi.resolve(reqId, false, errJson(BridgeError.SECURITY,"Bluetooth scan permission not granted"))
            return
        }

        val adapter = (getSystemService(Context.BLUETOOTH_SERVICE) as BluetoothManager).adapter
        if (adapter == null || !adapter.isEnabled) {
            Toast.makeText(this, "Please turn on Bluetooth", Toast.LENGTH_LONG).show()
            jsApi.resolve(reqId, false, errJson(BridgeError.NOT_FOUND,"Bluetooth is off"))
            return
        }
        if (adapter.bluetoothLeScanner == null) {
            jsApi.resolve(reqId, false, errJson(BridgeError.NOT_FOUND,"BLE scanner unavailable"))
            return
        }

        endSearch()
        pickerResolved = false
        foundAddrs.clear()
        foundNames.clear()

        val listAdapter = ArrayAdapter<String>(this, android.R.layout.simple_list_item_1, ArrayList())
        val dialog = AlertDialog.Builder(this)
            .setTitle("Searching for MeshCore devices…")
            .setAdapter(listAdapter) { _, which ->
                if (which in foundAddrs.indices) {
                    resolvePicker(reqId, foundAddrs[which], foundNames[which])
                }
            }
            .setNegativeButton("Cancel") { _, _ -> cancelPicker(reqId) }
            .setOnCancelListener { cancelPicker(reqId) }
            .create()
        pickerDialog = dialog

        // An empty list has to say why it is empty.
        fun tell(state: String) {
            val location = getSystemService(Context.LOCATION_SERVICE) as LocationManager
            dialog.setTitle(when {
                !adapter.isEnabled -> "Please turn on Bluetooth"
                foundAddrs.isNotEmpty() -> "Select MeshCore device"
                // Up to Android 11 nothing is found then.
                Build.VERSION.SDK_INT < 31 && !LocationManagerCompat.isLocationEnabled(location) ->
                    "Please turn on Location: without it, no device is found"
                else -> state
            })
        }

        // Goes on for as long as the list is open: a radio may be switched on
        // only now. (With the screen off Android pauses it.)
        fun search() {
            stopScan()
            tell("Searching for MeshCore devices…")
            val callback = object : ScanCallback() {
                override fun onScanResult(callbackType: Int, result: ScanResult) {
                    val name = result.scanRecord?.deviceName
                        ?: try { result.device.name } catch (e: Exception) { null }
                        ?: return
                    if (!filter.accepts(name, result.scanRecord)) return
                    val addr = result.device.address
                    if (foundAddrs.contains(addr)) return
                    foundAddrs.add(addr)
                    foundNames.add(name)
                    main.post {
                        listAdapter.add("$name\n$addr")
                        listAdapter.notifyDataSetChanged()
                        tell("")
                    }
                }

                override fun onScanFailed(errorCode: Int) {
                    main.post {
                        if (scanCallback !== this) return@post
                        stopScan()
                        tell("The search failed. Turning Bluetooth off and on may help.")
                    }
                }
            }
            scanCallback = callback
            try {
                adapter.bluetoothLeScanner!!.startScan(
                    null,
                    ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build(),
                    callback
                )
            } catch (_: Exception) {   // (Bluetooth is being turned off)
                callback.onScanFailed(0)
                return
            }
            // Begun anew every 15 s: Android refuses a sixth search within 30 s
            // without a word, and one that goes on for very long gets nothing more.
            // (Not behind another app: up to Android 11 that one would find nothing.)
            scanHintRunnable = object : Runnable {
                override fun run() {
                    if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) search()
                    else main.postDelayed(this, 15_000)
                    tell("No device found yet. Is it on, and not connected elsewhere?")
                }
            }.also { main.postDelayed(it, 15_000) }
        }
        search()

        // Turning Bluetooth off ends the search for good: begin anew when it is on again.
        scanReceiver = object : BroadcastReceiver() {
            override fun onReceive(c: Context, intent: Intent) {
                val on = intent.getIntExtra(BluetoothAdapter.EXTRA_STATE, BluetoothAdapter.ERROR) == BluetoothAdapter.STATE_ON
                if (on) search() else { stopScan(); tell("Searching for MeshCore devices…") }
            }
        }.also { registerReceiver(it, IntentFilter(BluetoothAdapter.ACTION_STATE_CHANGED)) }
        dialog.show()
    }

    private fun resolvePicker(reqId: String, address: String, name: String) {
        if (pickerResolved) return
        pickerResolved = true
        endSearch()
        saveKnownDevice(address, name)
        val info = JSONObject().put("id", address).put("name", name)
        jsApi.resolve(reqId, true, info.toString())
        pickerDialog?.dismiss()
        pickerDialog = null
    }

    private fun cancelPicker(reqId: String) {
        if (pickerResolved) return
        pickerResolved = true
        endSearch()
        // Matches the web app's expectation: user cancellation = NotFoundError.
        jsApi.resolve(reqId, false, errJson(BridgeError.NOT_FOUND,"User cancelled device selection"))
        pickerDialog = null
    }

    // The list is being closed (or has never been open: see onDestroy).
    private fun endSearch() {
        scanReceiver?.let { unregisterReceiver(it) }
        scanReceiver = null
        stopScan()
    }

    @SuppressLint("MissingPermission")
    private fun stopScan() {
        scanHintRunnable?.let { main.removeCallbacks(it) }
        scanHintRunnable = null
        val cb = scanCallback ?: return
        scanCallback = null
        try {
            val adapter = (getSystemService(Context.BLUETOOTH_SERVICE) as BluetoothManager).adapter
            adapter?.bluetoothLeScanner?.stopScan(cb)
        } catch (_: Exception) {}
    }

    // ---- known devices (for one-tap reconnect via getDevices) -----------

    fun getKnownDevices(reqId: String) {
        jsApi.resolve(reqId, true, loadKnown().toString())
    }

    private fun prefs() = getSharedPreferences("mc_prefs", Context.MODE_PRIVATE)

    private fun loadKnown(): JSONArray =
        try { JSONArray(prefs().getString("known", "[]")) } catch (e: Exception) { JSONArray() }

    private fun saveKnownDevice(address: String, name: String) {
        val arr = loadKnown()
        for (i in 0 until arr.length()) {
            if (arr.getJSONObject(i).optString("id") == address) return
        }
        arr.put(JSONObject().put("id", address).put("name", name))
        prefs().edit().putString("known", arr.toString()).apply()
    }

    // ---- battery optimization check ------------------------------------

    fun checkBatteryOptimization() {
        main.post {
            if (batteryCheckShown) return@post
            val pm = getSystemService(POWER_SERVICE) as PowerManager
            if (pm.isIgnoringBatteryOptimizations(packageName)) return@post
            batteryCheckShown = true
            val common = "Battery optimization is active for this app. Android may suspend " +
                "signal capture when the screen turns off — which defeats the main purpose " +
                "of the app.\n\n"
            // The 'direct' flavor can pop the one-tap system exemption dialog; the
            // 'play' flavor sends the user to the settings list to do it manually
            // (Google Play restricts the one-tap permission). See build.gradle.
            val message = common + if (BuildConfig.DIRECT_BATTERY_PROMPT)
                "Tap \"Open Settings\" and allow it to run unrestricted in the background."
            else
                "Tap \"Open Settings\", find MeshCore Signal Tester in the list, and set it " +
                "to unrestricted (not optimized)."
            AlertDialog.Builder(this)
                .setTitle("Allow unrestricted background use")
                .setMessage(message)
                .setPositiveButton("Open Settings") { _, _ ->
                    // Direct build: try the one-tap exemption dialog first. Play build
                    // (or any failure): fall back to the general settings list, then to
                    // the app-details screen.
                    var opened = false
                    if (BuildConfig.DIRECT_BATTERY_PROMPT) {
                        opened = try {
                            startActivity(Intent(
                                Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                Uri.parse("package:$packageName")
                            )); true
                        } catch (_: Exception) { false }
                    }
                    if (!opened) {
                        try {
                            startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                        } catch (_: Exception) {
                            try {
                                startActivity(Intent(
                                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                    Uri.parse("package:$packageName")
                                ))
                            } catch (_: Exception) {}
                        }
                    }
                }
                .setNegativeButton("Later", null)
                .show()
        }
    }

    // ---- helpers --------------------------------------------------------

    // The page's requestDevice() filters: a device is listed when its name
    // starts with one of `prefixes` or it advertises one of `services` (a radio
    // with a Bluetooth name of its own); with no filters at all, always.
    private class DeviceFilter(val prefixes: List<String>, val services: List<ParcelUuid>) {
        fun accepts(name: String, record: ScanRecord?): Boolean =
            (prefixes.isEmpty() && services.isEmpty()) ||
                prefixes.any { name.startsWith(it, ignoreCase = true) } ||
                record?.serviceUuids.orEmpty().any { it in services }
    }

    private fun parseFilters(filtersJson: String): DeviceFilter {
        val prefixes = ArrayList<String>()
        val services = ArrayList<ParcelUuid>()
        try {
            val filters = JSONObject(filtersJson).optJSONArray("filters") ?: JSONArray()
            for (i in 0 until filters.length()) {
                val f = filters.getJSONObject(i)
                f.optString("namePrefix").takeIf { it.isNotEmpty() }?.let { prefixes.add(it) }
                f.optString("name").takeIf { it.isNotEmpty() }?.let { prefixes.add(it) }
                val uuids = f.optJSONArray("services") ?: continue
                for (j in 0 until uuids.length()) services.add(ParcelUuid.fromString(uuids.getString(j)))
            }
        } catch (_: Exception) {}
        return DeviceFilter(prefixes, services)
    }
}
