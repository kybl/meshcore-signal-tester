package cz.kyblsoft.meshcore.signaltester

import android.content.Context
import android.view.View
import android.widget.FrameLayout

/**
 * Holds the WebView (and the view of its HTML fullscreen mode) and decides what
 * they learn about the window's visibility.
 *
 * When the screen goes off, or another app comes to the front, Android hides the
 * window. A WebView that learns this slows its page's timers down and after a
 * while stops the page altogether (after 5 minutes, since WebView 143 after one):
 * no timers and no database any more, only the calls from this side still get
 * through. So a capture in a pocket couldn't reconnect to a radio it had lost,
 * and the packets it received stayed in memory only, to be lost with the process.
 *
 * So while [keepAwake] is on, they are told that the window is visible. What the
 * page itself gets to know is the truth ([onShownChanged], see native-bridge.js),
 * so it still stops drawing.
 */
class PageFrame(context: Context, private val onShownChanged: (Boolean) -> Unit) : FrameLayout(context) {

    /** Is the page on the screen? Also read from the WebView's JS bridge thread. */
    @Volatile
    var shown = false
        private set

    var keepAwake = false
        set(on) {
            if (field == on) return
            field = on
            super.dispatchWindowVisibilityChanged(if (on) View.VISIBLE else windowVisibility)
        }

    override fun dispatchWindowVisibilityChanged(visibility: Int) {
        super.dispatchWindowVisibilityChanged(if (keepAwake) View.VISIBLE else visibility)
        updateShown(visibility)
    }

    // The first visibility comes with the attachment, not through dispatch…().
    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        updateShown(windowVisibility)
    }

    // So does a new child's, and it is the true one: the WebView rebuilt after a
    // crash with the screen off would be put to sleep.
    override fun onViewAdded(child: View) {
        super.onViewAdded(child)
        if (keepAwake) child.dispatchWindowVisibilityChanged(View.VISIBLE)
    }

    private fun updateShown(visibility: Int) {
        val now = visibility == View.VISIBLE
        if (shown == now) return
        shown = now
        onShownChanged(now)
    }
}
