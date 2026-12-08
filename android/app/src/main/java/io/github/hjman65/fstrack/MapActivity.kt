package io.github.hjman65.fstrack

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.JsResult
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.concurrent.thread

/**
 * The map: FSTrack's own web page in a WebView, in one of two modes.
 *
 * - Paired: the page comes from FSTrack on the PC, with the live flight and the logbook. This app
 *   connects, keeps the screen on, and finds the PC again if its address changes.
 * - Without a PC: the page is bundled in the app, and its /api requests are answered on the phone
 *   by FSTrack's Python code (see [LocalServer]). No sim and no logbook, everything else works.
 */
class MapActivity : Activity() {
    private var pc: PairedPc? = null
    private var local: LocalServer? = null
    private lateinit var web: WebView
    private lateinit var errorBox: LinearLayout
    private lateinit var errorText: TextView
    private val main = Handler(Looper.getMainLooper())
    private var reconnecting = false
    private val retry = Runnable { reconnect() }
    private val updates by lazy { AppUpdateUi(this) }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        pc = Store.load(this)
        if (pc == null) {
            if (!Store.isStandalone(this)) return backToConnect(null)
            local = LocalServer(applicationContext).also { it.warmUp() }
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        web = WebView(this).apply {
            setBackgroundColor(ConnectActivity.BG)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true  // remembers map layers and choices, like the PC
            settings.setSupportMultipleWindows(false)
            settings.userAgentString = settings.userAgentString + " FSTrackAndroid/" + appVersion()
            addJavascriptInterface(Bridge(), "FSTrackAndroid")
            webViewClient = Client()
            webChromeClient = Dialogs()
        }
        val root = FrameLayout(this).apply { setBackgroundColor(Color.parseColor("#0F172A")) }
        root.addView(web, FrameLayout.LayoutParams(-1, -1))
        errorBox = buildErrorBox()
        root.addView(errorBox, FrameLayout.LayoutParams(-1, -1))
        root.setOnApplyWindowInsetsListener { v, insets ->
            if (Build.VERSION.SDK_INT >= 30) {
                val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            }
            insets
        }
        setContentView(root)
        load()
        updates.autoCheck()
    }

    private fun appVersion(): String = try {
        packageManager.getPackageInfo(packageName, 0).versionName ?: "1"
    } catch (_: Exception) {
        "1"
    }

    private fun dp(v: Int) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun buildErrorBox(): LinearLayout {
        fun btn(label: String, onClick: () -> Unit) = Button(this).apply {
            text = label
            isAllCaps = false
            setTextColor(ConnectActivity.TEXT)
            background = GradientDrawable().apply {
                cornerRadius = dp(8).toFloat()
                setColor(Color.parseColor("#1E293B"))
                setStroke(dp(1), Color.parseColor("#334155"))
            }
            setOnClickListener { onClick() }
        }
        errorText = TextView(this).apply {
            setTextColor(ConnectActivity.TEXT)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            gravity = Gravity.CENTER
        }
        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(28), dp(28), dp(28), dp(28))
            setBackgroundColor(ConnectActivity.BG)
            visibility = View.GONE
            addView(errorText)
            addView(TextView(context).apply {
                text = "Trying again every few seconds…"
                setTextColor(ConnectActivity.MUTED)
                gravity = Gravity.CENTER
                setPadding(0, dp(8), 0, dp(20))
            })
            addView(btn("Try now") { reconnect() }, LinearLayout.LayoutParams(dp(240), -2))
            addView(btn("Use without the PC") { useWithoutPc() }, LinearLayout.LayoutParams(dp(240), -2).apply { topMargin = dp(10) })
            addView(btn("Connect to another PC") { connectToPc() }, LinearLayout.LayoutParams(dp(240), -2).apply { topMargin = dp(10) })
        }
    }

    private fun load() {
        val pc = pc
        if (pc == null) {
            web.loadUrl(LocalServer.BASE_URL)
            return
        }
        val cookies = CookieManager.getInstance()
        cookies.setCookie(pc.baseUrl, "fstrack_token=${pc.token}; Path=/; SameSite=Strict")
        cookies.flush()
        web.loadUrl(pc.baseUrl)
    }

    private fun showError(message: String) {
        errorText.text = message
        errorBox.visibility = View.VISIBLE
        main.removeCallbacks(retry)
        main.postDelayed(retry, 5000)
    }

    /** Can we reach the PC? If not, look for it on the Wi-Fi: its address may have changed. */
    private fun reconnect() {
        val pc = pc ?: return
        if (reconnecting) return
        reconnecting = true
        main.removeCallbacks(retry)
        thread {
            var target = pc
            var problem: String? = null
            try {
                val hello = Net.hello(pc.host, pc.port, pc.token)
                if (!hello.optBoolean("paired")) problem = UNPAIRED
            } catch (e: PairException) {
                problem = e.message
            } catch (_: Exception) {
                val moved = Net.discover().firstOrNull { it.id == pc.id }
                if (moved == null) problem = "Can't reach FSTrack on ${pc.name}.\nIs FSTrack running, with “Allow phones” on?"
                else target = pc.copy(host = moved.host, port = moved.port)
            }
            runOnUiThread {
                reconnecting = false
                if (isFinishing || isDestroyed) return@runOnUiThread
                when {
                    problem == UNPAIRED -> backToConnect("This phone was removed in FSTrack on ${pc.name}. Pair it again.")
                    problem != null -> showError(problem)
                    else -> {
                        if (target != pc) {
                            this.pc = target
                            Store.save(this, target)
                        }
                        errorBox.visibility = View.GONE
                        load()
                    }
                }
            }
        }
    }

    private fun backToConnect(message: String?) {
        Store.clear(this)
        startActivity(Intent(this, ConnectActivity::class.java)
            .putExtra(ConnectActivity.EXTRA_CHOOSE, true)
            .putExtra(ConnectActivity.EXTRA_MESSAGE, message))
        finish()
    }

    private fun connectToPc() {
        startActivity(Intent(this, ConnectActivity::class.java).putExtra(ConnectActivity.EXTRA_CHOOSE, true))
    }

    /** Forget the PC and open the map on its own. */
    private fun useWithoutPc() {
        Store.clear(this)
        Store.setStandalone(this, true)
        startActivity(Intent(this, MapActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
        finish()
    }

    override fun onResume() {
        super.onResume()
        if (::web.isInitialized) {
            updates.onResume()
            web.onResume()
            // Back from the background: the PC may have gone, or moved. The page reconnects
            // its live feed itself; this catches the cases it can't fix.
            if (pc != null && errorBox.visibility != View.VISIBLE) checkStillThere()
        }
    }

    override fun onPause() {
        if (::web.isInitialized) web.onPause()
        main.removeCallbacks(retry)
        super.onPause()
    }

    override fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        AppUpdates.listener = null
        if (::web.isInitialized) web.destroy()
        super.onDestroy()
    }

    private fun checkStillThere() {
        val pc = pc ?: return
        thread {
            val ok = runCatching { Net.hello(pc.host, pc.port, pc.token).optBoolean("paired") }
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                ok.onSuccess { if (!it) backToConnect("This phone was removed in FSTrack on ${pc.name}. Pair it again.") }
                    .onFailure { reconnect() }
            }
        }
    }

    private fun isOurs(uri: Uri): Boolean {
        val pc = pc ?: return uri.scheme == "https" && uri.host == LocalServer.HOST
        val base = Uri.parse(pc.baseUrl)
        return uri.scheme == "http" && uri.host == base.host && uri.port == base.port
    }

    private fun openExternally(uri: Uri) {
        if (uri.scheme != "http" && uri.scheme != "https") return
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        } catch (_: ActivityNotFoundException) {
        }
    }

    /** window.FSTrackAndroid in the page. */
    inner class Bridge {
        @JavascriptInterface
        fun openUrl(url: String) {
            runOnUiThread { openExternally(Uri.parse(url)) }
        }

        @JavascriptInterface
        fun isStandalone(): Boolean = pc == null

        @JavascriptInterface
        fun appVersion(): String = updates.version()

        @JavascriptInterface
        fun checkForUpdates() {
            runOnUiThread { updates.check(manual = true) }
        }

        @JavascriptInterface
        fun pcName(): String = pc?.name ?: ""

        @JavascriptInterface
        fun connectToPc() {
            runOnUiThread { this@MapActivity.connectToPc() }
        }

        @JavascriptInterface
        fun useWithoutPc() {
            runOnUiThread { this@MapActivity.useWithoutPc() }
        }
    }

    /** The page's alert() and confirm(), as FSTrack dialogs (a WebView shows none by default). */
    inner class Dialogs : WebChromeClient() {
        override fun onJsAlert(view: WebView, url: String, message: String, result: JsResult): Boolean {
            AlertDialog.Builder(this@MapActivity).setTitle("FSTrack").setMessage(message)
                .setPositiveButton("OK") { _, _ -> result.confirm() }
                .setOnCancelListener { result.cancel() }
                .show()
            return true
        }

        override fun onJsConfirm(view: WebView, url: String, message: String, result: JsResult): Boolean {
            AlertDialog.Builder(this@MapActivity).setTitle("FSTrack").setMessage(message)
                .setPositiveButton("OK") { _, _ -> result.confirm() }
                .setNegativeButton("Cancel") { _, _ -> result.cancel() }
                .setOnCancelListener { result.cancel() }
                .show()
            return true
        }
    }

    inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (isOurs(request.url)) return false
            openExternally(request.url)  // SimBrief, VATSIM, map credits: the phone's browser
            return true
        }

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
            local?.serve(request)

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame && pc != null) reconnect()
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            if (!request.isForMainFrame || pc == null) return
            when (response.statusCode) {
                401 -> reconnect()  // checks with the PC, then asks to pair again if needed
                503 -> showError("Phone connections are switched off in FSTrack on ${pc?.name}.\nTurn on “Allow phones” in Settings.")
            }
        }
    }

    companion object {
        private const val UNPAIRED = "unpaired"
    }
}
