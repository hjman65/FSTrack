package io.github.hjman65.fstrack

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FlightAlertsTest {
    private val all = NotifySettings()

    private fun brief(phase: String, vararg events: Pair<Int, String>, boot: String = "a", ago: Int = 5,
                      tod: Long? = null, left: Long? = 3900) = JSONObject()
        .put("connected", true).put("sim", "X-Plane").put("phase", phase).put("flight_id", 7)
        .put("callsign", "ASA42").put("origin", "KSEA").put("destination", "KPDX")
        .put("progress", 0.5).put("left_s", left ?: JSONObject.NULL).put("tod_in_s", tod ?: JSONObject.NULL)
        .put("tod_nm", 70.0).put("boot", boot)
        .put("events", JSONArray(events.map { JSONObject().put("seq", it.first).put("event", it.second).put("ago_s", ago) }))

    @Test
    fun takeoffAndLandingOnlyWhenNew() {
        val a = FlightAlerts()
        // What happened before the phone connected isn't news.
        assertTrue(a.alerts(brief("airborne", 1 to "takeoff"), all).isEmpty())
        val landed = a.alerts(brief("landed", 1 to "takeoff", 2 to "touchdown:142"), all)
        assertEquals(listOf(Alert(FlightAlerts.ID_LANDING, "Landed at KPDX", "Touchdown at 142 fpm · ASA42")), landed)
        assertTrue(a.alerts(brief("landed", 1 to "takeoff", 2 to "touchdown:142"), all).isEmpty())

        // FSTrack restarted on the PC: numbering starts again, and the new takeoff counts.
        val took = a.alerts(brief("airborne", 1 to "takeoff", boot = "b"), all)
        assertEquals("Took off from KSEA", took.single().title)
        assertEquals("ASA42 · KSEA → KPDX · about 1h 05m to go", took.single().text)
    }

    @Test
    fun switchedOffAndStaleEventsAreSkipped() {
        val a = FlightAlerts()
        a.alerts(brief("taxi_out"), all)
        assertTrue(a.alerts(brief("airborne", 1 to "takeoff"), all.copy(takeoff = false)).isEmpty())
        assertTrue(a.alerts(brief("landed", 1 to "takeoff", 2 to "touchdown:300", ago = 3600), all).isEmpty())
    }

    @Test
    fun topOfDescentOncePerFlight() {
        val a = FlightAlerts()
        assertTrue(a.alerts(brief("airborne", tod = 3600), all).isEmpty())
        val tod = a.alerts(brief("airborne", tod = 1790), all).single()
        assertEquals(Alert(FlightAlerts.ID_TOD, "Top of descent in 30 min", "70 nm · ASA42 · KSEA → KPDX"), tod)
        assertTrue(a.alerts(brief("airborne", tod = 1500), all).isEmpty())
        // Switched off: none, and not later either.
        val b = FlightAlerts()
        assertTrue(b.alerts(brief("airborne", tod = 1700), all.copy(tod = false)).isEmpty())
        assertTrue(b.alerts(brief("airborne", tod = 1600), all).isEmpty())
    }

    @Test
    fun datalinkClearance() {
        fun msg(id: Int, text: String, answered: String? = null, ago: Int = 5) = JSONObject().put("id", id).put("from", "KSEA")
            .put("text", text).put("answers", JSONArray(listOf("WILCO", "UNABLE", "STANDBY")))
            .put("answered", answered ?: JSONObject.NULL).put("ago_s", ago)
        fun withMsgs(vararg m: JSONObject, boot: String = "a") = brief("idle", boot = boot).put("datalink", JSONArray(m.toList()))
        val a = FlightAlerts()
        assertTrue(a.alerts(withMsgs(msg(1, "OLD")), all).isEmpty())  // from before the phone connected
        val clr = a.alerts(withMsgs(msg(1, "OLD"), msg(2, "CLD 1402 KSEA PDC 001 ASA42 CLRD TO KPDX\nSQUAWK 4321")), all).single()
        assertEquals(Alert(FlightAlerts.datalinkNoteId(2), "Clearance from KSEA", "CLD 1402 KSEA PDC 001 ASA42 CLRD TO KPDX\nSQUAWK 4321",
            listOf("WILCO", "UNABLE", "STANDBY"), 2), clr)
        assertTrue(a.alerts(withMsgs(msg(2, "CLD")), all).isEmpty())
        // Answered already, too old, or switched off: no notification.
        assertTrue(a.alerts(withMsgs(msg(3, "CLD", answered = "WILCO"), msg(4, "CLD", ago = 3600)), all).isEmpty())
        assertTrue(a.alerts(withMsgs(msg(5, "CLD")), all.copy(datalink = false)).isEmpty())
        // FSTrack restarted: numbering starts again.
        assertEquals("Datalink from KSEA", a.alerts(withMsgs(msg(1, "CONTACT 121.7"), boot = "b"), all).single().title)
    }

    @Test
    fun ongoingNotification() {
        val now = 1_000_000L
        val flying = FlightAlerts.ongoing(brief("airborne"), "SIMPC", now)
        assertEquals(Ongoing("ASA42 · KSEA → KPDX", "1h 05m left", 500, now + 3_900_000), flying)
        assertNull(FlightAlerts.ongoing(brief("airborne", left = null), "SIMPC", now).endsAtMs)
        assertEquals("Can't reach SIMPC", FlightAlerts.ongoing(null, "SIMPC", now).title)
        assertEquals("Waiting for the sim", FlightAlerts.ongoing(JSONObject().put("connected", false), "SIMPC", now).title)
        val landed = brief("landed").put("landing_vs_fpm", -142.4).put("progress", 1.0)
        assertEquals(Ongoing("ASA42 · KSEA → KPDX", "Landed at KPDX · 142 fpm", 1000, null), FlightAlerts.ongoing(landed, "SIMPC", now))
    }

    @Test
    fun asksMoreOftenWhenSomethingsAboutToHappen() {
        assertEquals(FlightAlerts.FAST_POLL_MS, FlightAlerts.nextPollMs(brief("taxi_out")))
        assertEquals(FlightAlerts.CRUISE_POLL_MS, FlightAlerts.nextPollMs(brief("airborne", left = 3900)))
        assertEquals(FlightAlerts.FAST_POLL_MS, FlightAlerts.nextPollMs(brief("airborne", left = 600)))  // landing soon
        assertEquals(FlightAlerts.FAST_POLL_MS, FlightAlerts.nextPollMs(brief("airborne", left = null)))  // can't tell
        assertEquals(FlightAlerts.DATALINK_POLL_MS, FlightAlerts.nextPollMs(brief("idle").put("datalink_listening", true)))
        assertNull(FlightAlerts.nextPollMs(brief("idle")))
        assertNull(FlightAlerts.nextPollMs(brief("landed")))
        assertNull(FlightAlerts.nextPollMs(brief("airborne").put("connected", false)))
        assertNull(FlightAlerts.nextPollMs(null))
    }

    @Test
    fun testNotificationsShowOneOfEach() {
        val (alerts, ongoing) = FlightAlerts.samples(1_000_000L)
        assertEquals(listOf(FlightAlerts.ID_TAKEOFF, FlightAlerts.ID_LANDING, FlightAlerts.ID_TOD), alerts.map { it.id }.filter { it < 100 })
        val clearance = alerts.single { it.msgId != null }
        assertEquals("Clearance from KSEA", clearance.title)
        assertEquals(-1, clearance.msgId)  // answering it goes nowhere
        assertEquals(listOf("WILCO", "UNABLE", "STANDBY"), clearance.answers)
        assertEquals("40 min left", ongoing.text)
        assertEquals(1_000_000L + 2_400_000L, ongoing.endsAtMs)
    }

    @Test
    fun formatsMinutes() {
        assertEquals("25 min", FlightAlerts.fmtMins(25.2))
        assertEquals("2h 05m", FlightAlerts.fmtMins(125.0))
    }
}
