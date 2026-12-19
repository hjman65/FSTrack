package io.github.hjman65.fstrack

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.roundToInt

/** Which notifications are on. Kept on this phone; all on until switched off in Settings. */
data class NotifySettings(
    val ongoing: Boolean = true,
    val takeoff: Boolean = true,
    val landing: Boolean = true,
    val tod: Boolean = true,
    val datalink: Boolean = true,
) {
    val any: Boolean get() = ongoing || takeoff || landing || tod || datalink

    fun toJson(): JSONObject = KEYS.zip(listOf(ongoing, takeoff, landing, tod, datalink))
        .fold(JSONObject()) { j, (k, v) -> j.put(k, v) }

    companion object {
        /** In the order of the fields above; also the names the Settings page uses. */
        val KEYS = listOf("ongoing", "takeoff", "landing", "tod", "datalink")

        fun load(ctx: Context): NotifySettings {
            val p = Store.prefs(ctx)
            val on = KEYS.map { p.getBoolean("notify_$it", true) }
            return NotifySettings(on[0], on[1], on[2], on[3], on[4])
        }

        fun set(ctx: Context, key: String, on: Boolean) {
            if (key in KEYS) Store.prefs(ctx).edit().putBoolean("notify_$key", on).apply()
        }

        /** Whether Android's "allow notifications?" question has been asked already. */
        fun asked(ctx: Context): Boolean = Store.prefs(ctx).getBoolean("notify_asked", false)

        fun markAsked(ctx: Context) {
            Store.prefs(ctx).edit().putBoolean("notify_asked", true).apply()
        }
    }
}

/**
 * A one-off notification. Each kind has its own id, so a new one replaces the last of its kind; each datalink
 * message has its own. A datalink message ([msgId] set) shows in full, can be answered from the notification
 * ([answers]), and opens the ATC page.
 */
data class Alert(
    val id: Int, val title: String, val text: String,
    val answers: List<String> = emptyList(), val msgId: Int? = null,
)

/** The ongoing notification's content. progress is 0..[FlightAlerts.PROGRESS_MAX], or null for no bar. */
data class Ongoing(val title: String, val text: String, val progress: Int?, val endsAtMs: Long?)

/**
 * Turns what FSTrack on the PC reports (/api/brief) into notifications: takeoff, landing, half an hour to the
 * top of descent, datalink clearances, and the ongoing one with the time left. No Android calls in here, so it
 * can be tested on its own.
 */
class FlightAlerts {
    private var boot: String? = null
    private var lastSeq = 0
    private var lastDatalink = 0
    private var todDoneFor: String? = null

    fun alerts(b: JSONObject, s: NotifySettings): List<Alert> {
        val events = objs(b.optJSONArray("events"))
        val datalink = objs(b.optJSONArray("datalink"))
        val thisBoot = b.optString("boot")
        when (boot) {
            null -> {  // just connected: what already happened isn't news
                lastSeq = events.maxOfOrNull { it.optInt("seq") } ?: 0
                lastDatalink = datalink.maxOfOrNull { it.optInt("id") } ?: 0
            }
            thisBoot -> {}
            else -> {  // FSTrack restarted, and counts events and messages from 1 again
                lastSeq = 0
                lastDatalink = 0
            }
        }
        boot = thisBoot

        val out = mutableListOf<Alert>()
        val route = routeText(b)
        // Only what's new, and not what's too late to be useful (the phone was away).
        val newEvents = events.filter { it.optInt("seq") > lastSeq }
        lastSeq = maxOf(lastSeq, newEvents.maxOfOrNull { it.optInt("seq") } ?: 0)
        for (e in newEvents.filter { it.optDouble("ago_s", 0.0) <= STALE_S }) {
            val parts = e.optString("event").split(":")
            when (parts[0]) {
                "takeoff" -> if (s.takeoff) {
                    val from = str(b, "origin")
                    out += Alert(ID_TAKEOFF, if (from != null) "Took off from $from" else "Took off",
                        listOfNotNull(route, secs(b, "left_s")?.let { "about ${fmtMins(it / 60.0)} to go" })
                            .joinToString(" · ").ifEmpty { "Have a good flight" })
                }
                "touchdown" -> if (s.landing) {
                    val at = str(b, "destination")
                    val fpm = parts.getOrNull(1)?.toIntOrNull()
                    out += Alert(ID_LANDING, if (at != null) "Landed at $at" else "Landed",
                        listOfNotNull(fpm?.let { "Touchdown at $it fpm" }, str(b, "callsign")).joinToString(" · "))
                }
            }
        }

        // ATC's datalink messages (a clearance), each in full, with its answers.
        val newMessages = datalink.filter { it.optInt("id") > lastDatalink }
        lastDatalink = maxOf(lastDatalink, newMessages.maxOfOrNull { it.optInt("id") } ?: 0)
        if (s.datalink) for (m in newMessages.filter { it.optDouble("ago_s", 0.0) <= STALE_S && it.isNull("answered") }) {
            val id = m.optInt("id")
            val text = m.optString("text")
            val from = m.optString("from")
            val answers = m.optJSONArray("answers")?.let { a -> (0 until a.length()).map { a.getString(it) } } ?: emptyList()
            out += Alert(datalinkNoteId(id), if (CLEARANCE.containsMatchIn(text)) "Clearance from $from" else "Datalink from $from",
                text, answers, id)
        }

        // Half an hour out, once per flight. Loading a plan later in the flight still gets one, if there's
        // a minute or more to go.
        val tod = secs(b, "tod_in_s")
        val flight = b.opt("flight_id")?.takeIf { it != JSONObject.NULL }?.toString()
        if (tod != null && tod <= TOD_ALERT_S && flight != null && todDoneFor != flight) {
            todDoneFor = flight
            if (s.tod && tod >= 60) {
                val nm = b.optDouble("tod_nm", Double.NaN)
                out += Alert(ID_TOD, "Top of descent in ${fmtMins(tod / 60.0)}",
                    listOfNotNull(if (nm.isNaN()) null else "${nm.roundToInt()} nm", route).joinToString(" · "))
            }
        }
        return out
    }

    companion object {
        const val ID_ONGOING = 1
        const val ID_TAKEOFF = 10
        const val ID_LANDING = 11
        const val ID_TOD = 12
        private const val ID_DATALINK = 100
        private val CLEARANCE = Regex("\\b(CLD|CLRD|CLEARED|PDC|DCL)\\b")
        const val PROGRESS_MAX = 1000
        const val TOD_ALERT_S = 30 * 60L
        const val STALE_S = 10 * 60.0
        const val FAST_POLL_MS = 5_000L
        const val DATALINK_POLL_MS = 20_000L  // as often as the PC asks SayIntentions
        const val CRUISE_POLL_MS = 30_000L
        const val IDLE_POLL_MS = 20_000L

        /** Each datalink message's notification, so it can be taken away once answered. */
        fun datalinkNoteId(msgId: Int) = ID_DATALINK + msgId % 100

        /**
         * How soon to ask the PC again: often around takeoff and landing, less in the cruise, where the
         * notification counts down by itself (and the half hour to the top of descent can wait 30 s).
         * Null: nothing about to happen, so the phone needn't stay awake for it ([IDLE_POLL_MS] then).
         */
        fun nextPollMs(b: JSONObject?): Long? {
            if (b == null) return null
            val phase = if (b.optBoolean("connected")) b.optString("phase") else ""
            val left = secs(b, "left_s")
            return when {
                phase == "taxi_out" -> FAST_POLL_MS
                phase == "airborne" && (left == null || left < 20 * 60) -> FAST_POLL_MS  // landing soon, or can't tell
                b.optBoolean("datalink_listening") -> DATALINK_POLL_MS
                phase == "airborne" -> CRUISE_POLL_MS
                else -> null  // landed (perhaps parked for hours), or no flight
            }
        }

        private fun objs(a: JSONArray?): List<JSONObject> = if (a == null) emptyList() else (0 until a.length()).map(a::getJSONObject)

        private fun str(b: JSONObject, key: String): String? =
            if (b.isNull(key)) null else b.optString(key).ifEmpty { null }

        private fun secs(b: JSONObject, key: String): Long? = b.optLong(key, -1).takeIf { it >= 0 }

        /** "ASA42 · KSEA → KPDX", whatever of it is known. */
        fun routeText(b: JSONObject): String? {
            val ends = listOf(str(b, "origin"), str(b, "destination"))
            val route = when {
                ends[0] != null && ends[1] != null -> "${ends[0]} → ${ends[1]}"
                ends[1] != null -> "to ${ends[1]}"
                ends[0] != null -> "from ${ends[0]}"
                else -> null
            }
            return listOfNotNull(str(b, "callsign"), route).joinToString(" · ").ifEmpty { null }
        }

        /** 25 min, or 2h 05m, like the page. */
        fun fmtMins(min: Double): String {
            val m = maxOf(0, min.roundToInt())
            return if (m >= 60) "${m / 60}h ${(m % 60).toString().padStart(2, '0')}m" else "$m min"
        }

        /**
         * One of each notification, made from a made-up flight by the same code as the real ones, so they can
         * be seen without a PC or a flight (Settings → "Show test notifications"). The clearance's [Alert.msgId]
         * is negative: answering it goes nowhere.
         */
        fun samples(nowMs: Long): Pair<List<Alert>, Ongoing> {
            val all = NotifySettings()
            val fa = FlightAlerts()
            fa.alerts(JSONObject().put("boot", "test"), all)  // the baseline: nothing yet
            val b = JSONObject()
                .put("boot", "test").put("connected", true).put("sim", "Test").put("phase", "airborne").put("flight_id", "test")
                .put("callsign", "ASA42").put("origin", "KSEA").put("destination", "KPDX")
                .put("progress", 0.35).put("left_s", 2400).put("tod_in_s", 1740).put("tod_nm", 212)
                .put("events", JSONArray()
                    .put(JSONObject().put("seq", 1).put("event", "takeoff").put("ago_s", 0))
                    .put(JSONObject().put("seq", 2).put("event", "touchdown:-142").put("ago_s", 0)))
                .put("datalink", JSONArray().put(JSONObject().put("id", 1).put("from", "KSEA").put("ago_s", 0).put("answered", JSONObject.NULL)
                    .put("text", "CLD 1402 KSEA PDC 001 ASA42 CLRD TO KPDX OFF 16L VIA SUMMA1\nSQUAWK 4321 TEST ONLY")
                    .put("answers", JSONArray(listOf("WILCO", "UNABLE", "STANDBY")))))
            val alerts = fa.alerts(b, all).map { if (it.msgId != null) it.copy(msgId = -1) else it }
            return alerts to ongoing(b, "your PC", nowMs)
        }

        /** The ongoing notification. [b] is null when the PC doesn't answer. */
        fun ongoing(b: JSONObject?, pcName: String, nowMs: Long): Ongoing {
            if (b == null) return Ongoing("Can't reach $pcName", "Is FSTrack running, on the same Wi-Fi?", null, null)
            if (!b.optBoolean("connected")) return Ongoing("Waiting for the sim", "FSTrack on $pcName", null, null)
            val bar = if (b.isNull("progress")) null else (b.optDouble("progress") * PROGRESS_MAX).roundToInt().coerceIn(0, PROGRESS_MAX)
            val route = routeText(b)
            return when (b.optString("phase")) {
                "taxi_out" -> Ongoing(route ?: "Taxiing out", if (route != null) "Taxiing out" else "FSTrack on $pcName", bar, null)
                "airborne" -> {
                    val left = secs(b, "left_s")
                    val text = if (left != null) "${fmtMins(left / 60.0)} left" else "In the air"
                    Ongoing(route ?: "In the air", text, bar, left?.let { nowMs + it * 1000 })
                }
                "landed" -> {
                    val fpm = b.optDouble("landing_vs_fpm", Double.NaN)
                    val at = str(b, "destination")
                    Ongoing(route ?: "Landed", listOfNotNull(if (at != null) "Landed at $at" else "Landed",
                        if (fpm.isNaN()) null else "${Math.abs(fpm).roundToInt()} fpm").joinToString(" · "), bar, null)
                }
                else -> Ongoing("Ready for your flight", "${b.optString("sim").ifEmpty { "Sim" }} on $pcName", null, null)
            }
        }
    }
}
