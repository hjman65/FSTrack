package io.github.hjman65.fstrack

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.InputFilter
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import kotlin.concurrent.thread

/**
 * First screen: find FSTrack on the Wi-Fi (or type its address) and pair with the 6-digit code
 * shown in FSTrack's Settings on the PC. Once paired, the app opens straight to the map.
 */
class ConnectActivity : Activity() {
    private lateinit var list: LinearLayout
    private lateinit var status: TextView
    private lateinit var spinner: ProgressBar
    private lateinit var address: EditText
    private var searching = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val choosing = intent.getBooleanExtra(EXTRA_CHOOSE, false)
        if (!choosing && (Store.load(this) != null || Store.isStandalone(this))) {
            openMap()
            return
        }
        setContentView(buildUi(intent.getStringExtra(EXTRA_MESSAGE)))
        search()
    }

    private fun dp(v: Int) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun text(s: CharSequence, sizeSp: Float = 15f, color: Int = TEXT, bold: Boolean = false) = TextView(this).apply {
        text = s
        setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp)
        setTextColor(color)
        if (bold) typeface = Typeface.DEFAULT_BOLD
    }

    private fun button(label: String, primary: Boolean = false, onClick: () -> Unit) = Button(this).apply {
        text = label
        isAllCaps = false
        setTextColor(if (primary) Color.parseColor("#DCFCE7") else TEXT)
        background = GradientDrawable().apply {
            cornerRadius = dp(8).toFloat()
            setColor(Color.parseColor(if (primary) "#14532D" else "#1E293B"))
            setStroke(dp(1), Color.parseColor(if (primary) "#4ADE80" else "#334155"))
        }
        setOnClickListener { onClick() }
    }

    private fun buildUi(message: String?): View {
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(24), dp(20), dp(24))
        }
        val title = text("FSTrack", 28f, ACCENT, bold = true)
        col.addView(title)
        col.addView(text("Your flight from the PC, on this phone", 15f, MUTED))
        if (message != null) {
            col.addView(text(message, 15f, Color.parseColor("#FBBF24")).apply { setPadding(0, dp(16), 0, 0) })
        }
        col.addView(text("Connect to FSTrack on your PC to follow your flight live. Or skip this and use the map " +
            "on its own: weather, VATSIM, airport diagrams and your SimBrief plan, no PC needed.", 15f).apply {
            setPadding(0, dp(16), 0, dp(10))
            setLineSpacing(0f, 1.2f)
        })
        col.addView(button("Use without a PC", primary = true) {
            Store.setStandalone(this, true)
            openMap()
        }, LinearLayout.LayoutParams(-1, -2))
        col.addView(text("To connect: on your PC, open FSTrack → Settings and turn on “Allow phones”. " +
            "Then pick your PC below and enter the pairing code shown there.", 15f).apply {
            setPadding(0, dp(24), 0, dp(4))
            setLineSpacing(0f, 1.2f)
        })

        col.addView(text("On this Wi-Fi", 13f, MUTED, bold = true).apply { setPadding(0, dp(16), 0, dp(8)) })
        val statusRow = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        spinner = ProgressBar(this).apply { isIndeterminate = true }
        statusRow.addView(spinner, LinearLayout.LayoutParams(dp(22), dp(22)).apply { marginEnd = dp(10) })
        status = text("", 14f, MUTED)
        statusRow.addView(status)
        col.addView(statusRow)
        list = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        col.addView(list)
        col.addView(button("Search again") { search() }, LinearLayout.LayoutParams(-2, -2).apply { topMargin = dp(8) })

        col.addView(text("Or enter the address shown in FSTrack", 13f, MUTED, bold = true).apply { setPadding(0, dp(28), 0, dp(8)) })
        val row = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        address = EditText(this).apply {
            hint = "192.168.1.20:${Net.DEFAULT_PORT}"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setTextColor(TEXT)
            setHintTextColor(Color.parseColor("#64748B"))
            isSingleLine = true
        }
        row.addView(address, LinearLayout.LayoutParams(0, -2, 1f))
        row.addView(button("Connect") { connectManually() }, LinearLayout.LayoutParams(-2, -2).apply { marginStart = dp(8) })
        col.addView(row)

        val scroll = ScrollView(this).apply {
            setBackgroundColor(BG)
            addView(col)
        }
        // Edge to edge (Android 15+): keep clear of the status and navigation bars.
        scroll.setOnApplyWindowInsetsListener { v, insets ->
            if (Build.VERSION.SDK_INT >= 30) {
                val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime())
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            }
            insets
        }
        return scroll
    }

    private fun search() {
        if (searching) return
        searching = true
        spinner.visibility = View.VISIBLE
        status.text = "Looking for FSTrack…"
        list.removeAllViews()
        thread {
            val found = Net.discover()
            runOnUiThread {
                searching = false
                if (isFinishing) return@runOnUiThread
                spinner.visibility = View.GONE
                status.text = if (found.isEmpty()) "No FSTrack found. Is “Allow phones” on, and is this phone on the same Wi-Fi?"
                else "Tap your PC:"
                for (pc in found) {
                    list.addView(button("${pc.name}   ·   ${pc.host}") { askCode(pc.host, pc.port, pc.name) },
                        LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(8) })
                }
            }
        }
    }

    private fun connectManually() {
        val parsed = Net.parseAddress(address.text.toString())
        if (parsed == null) {
            address.error = "Enter an address like 192.168.1.20:${Net.DEFAULT_PORT}"
            return
        }
        val (host, port) = parsed
        status.text = "Connecting to $host…"
        thread {
            val result = runCatching { Net.hello(host, port) }
            runOnUiThread {
                result.onSuccess { askCode(host, port, it.optString("name", host)) }
                    .onFailure { status.text = "Couldn't reach FSTrack at $host:$port (${it.message ?: "no answer"})" }
            }
        }
    }

    private fun askCode(host: String, port: Int, name: String, error: String? = null) {
        val input = EditText(this).apply {
            inputType = InputType.TYPE_CLASS_NUMBER
            filters = arrayOf(InputFilter.LengthFilter(6))
            hint = "6-digit code"
            gravity = Gravity.CENTER
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 26f)
            letterSpacing = 0.3f
        }
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24), dp(8), dp(24), 0)
            if (error != null) addView(TextView(context).apply { text = error; setTextColor(Color.parseColor("#F87171")) })
            addView(input)
        }
        AlertDialog.Builder(this)
            .setTitle("Pair with $name")
            .setMessage("Enter the pairing code from FSTrack → Settings on the PC.")
            .setView(box)
            .setPositiveButton("Pair") { _, _ -> pair(host, port, name, input.text.toString()) }
            .setNegativeButton("Cancel", null)
            .show()
        input.requestFocus()
    }

    private fun pair(host: String, port: Int, name: String, code: String) {
        status.text = "Pairing with $name…"
        thread {
            val result = runCatching { Net.pair(host, port, code.trim(), deviceName()) }
            runOnUiThread {
                result.onSuccess {
                    Store.save(this, it)
                    Store.setStandalone(this, false)
                    openMap()
                }.onFailure {
                    status.text = ""
                    askCode(host, port, name, it.message ?: "Couldn't pair")
                }
            }
        }
    }

    private fun deviceName(): String {
        val named = try { Settings.Global.getString(contentResolver, Settings.Global.DEVICE_NAME) } catch (_: Exception) { null }
        if (!named.isNullOrBlank()) return named
        val model = Build.MODEL ?: "Android phone"
        val maker = Build.MANUFACTURER ?: ""
        return if (model.startsWith(maker, ignoreCase = true)) model else "${maker.replaceFirstChar { it.uppercase() }} $model".trim()
    }

    private fun openMap() {
        // A fresh task: a map left open for another PC must not linger behind this one.
        startActivity(Intent(this, MapActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
        finish()
    }

    companion object {
        const val EXTRA_CHOOSE = "choose"
        const val EXTRA_MESSAGE = "message"
        val BG = Color.parseColor("#0B1220")
        val TEXT = Color.parseColor("#E2E8F0")
        val MUTED = Color.parseColor("#94A3B8")
        val ACCENT = Color.parseColor("#38BDF8")
    }
}
