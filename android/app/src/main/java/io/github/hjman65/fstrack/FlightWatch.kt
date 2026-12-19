package io.github.hjman65.fstrack

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import org.json.JSONObject
import kotlin.concurrent.thread

/**
 * Follows the flight on the paired PC while the app is in the background, for the notifications: takeoff,
 * landing, half an hour to the top of descent, and an ongoing one with the time left and a progress bar.
 *
 * They come from the PC over the Wi-Fi, not through Google's push service: FSTrack has no server or
 * accounts, and the PC is on the same network anyway. Android only lets an app keep doing this with a
 * notification showing (a foreground service), which doubles as the ongoing one.
 *
 * It starts when the map opens (Android doesn't allow starting it from the background), and stops when
 * the notifications are all off, the phone is unpaired, "Stop" is tapped, or there's been no flight for
 * a while with the app closed.
 */
class FlightWatch : Service() {
    @Volatile private var running = false
    private var worker: Thread? = null
    private val alerts = FlightAlerts()
    private var wake: PowerManager.WakeLock? = null
    private var lastShown: Ongoing? = null
    private var lastOngoingOn: Boolean? = null  // the flight-in-progress setting it was shown with

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (intent?.action == ACTION_TEST) {
            channels()
            showSamples()
            if (!running) stopSelf()
            return START_NOT_STICKY
        }
        if (intent?.action == ACTION_ANSWER) {  // WILCO or UNABLE on a datalink notification
            answer(intent.getIntExtra(EXTRA_MSG, 0), intent.getStringExtra(EXTRA_ANSWER) ?: "", intent.getIntExtra(EXTRA_NOTE, 0))
            return START_NOT_STICKY
        }
        // Started as a foreground service: Android needs the notification up before anything else, even
        // when it's about to stop again.
        channels()
        val pc = Store.load(this)
        val showing = lastShown ?: Ongoing("Connecting to ${pc?.name ?: "your PC"}…", "FSTrack", null, null)
        val note = build(showing, NotifySettings.load(this))
        if (Build.VERSION.SDK_INT >= 34) startForeground(FlightAlerts.ID_ONGOING, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(FlightAlerts.ID_ONGOING, note)
        if (pc == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (!running) {
            running = true
            worker = thread(name = "flight-watch") { loop() }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        running = false
        worker?.interrupt()
        wake?.takeIf { it.isHeld }?.release()
        super.onDestroy()
    }

    private fun loop() {
        var failures = 0
        var quietSince = System.currentTimeMillis()
        while (running) {
            var pc = Store.load(this) ?: return finish()
            val settings = NotifySettings.load(this)
            if (!settings.any || !notificationsAllowed(this)) return finish()

            val brief: JSONObject? = try {
                Net.brief(pc).also { failures = 0 }
            } catch (e: PairException) {
                if (e.status == 401) return finish()  // removed on the PC
                null
            } catch (_: Exception) {
                null
            }
            if (brief == null && ++failures % 6 == 0) {
                // The PC's address may have changed: look for it on the Wi-Fi.
                Net.discover().firstOrNull { it.id == pc.id }?.let {
                    pc = pc.copy(host = it.host, port = it.port)
                    Store.save(this, pc)
                }
            }

            if (!running) return  // stopped while asking: don't leave a notification behind
            val nm = getSystemService(NotificationManager::class.java)
            if (brief != null) {
                for (a in alerts.alerts(brief, settings)) nm.notify(a.id, alert(a))
                // Answered on the PC or in the app: the notification has done its job.
                brief.optJSONArray("datalink")?.let { d ->
                    for (i in 0 until d.length()) {
                        val m = d.getJSONObject(i)
                        if (!m.isNull("answered") && m.optString("answered") != "STANDBY") nm.cancel(FlightAlerts.datalinkNoteId(m.optInt("id")))
                    }
                }
            }
            val now = System.currentTimeMillis()
            val shown = FlightAlerts.ongoing(brief, pc.name, now)
            // Only when it changed: the landing time wobbles by seconds from one answer to the next.
            val last = lastShown
            if (last == null || settings.ongoing != lastOngoingOn || shown.copy(endsAtMs = null) != last.copy(endsAtMs = null) ||
                Math.abs((shown.endsAtMs ?: 0) - (last.endsAtMs ?: 0)) > 60_000) {
                nm.notify(FlightAlerts.ID_ONGOING, build(shown, settings))
                lastShown = shown
                lastOngoingOn = settings.ongoing
            }

            // During a flight (or waiting for a clearance at the gate), keep the phone awake enough to ask
            // when it matters. Otherwise ask now and then, and give up a while after the app was closed.
            val next = FlightAlerts.nextPollMs(brief)
            awake(next != null)
            if (next != null || appVisible) quietSince = now
            else if (now - quietSince > GIVE_UP_MS) return finish()
            try {
                Thread.sleep(next ?: FlightAlerts.IDLE_POLL_MS)
            } catch (_: InterruptedException) {
                return
            }
        }
    }

    private fun finish() {
        running = false
        awake(false)
        stopSelf()
    }

    private fun awake(on: Boolean) {
        val w = wake ?: getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "fstrack:flight").apply { setReferenceCounted(false) }
            .also { wake = it }
        if (on) w.acquire(10 * 60 * 1000L)  // renewed each time round; lapses by itself if anything goes wrong
        else if (w.isHeld) w.release()
    }

    private fun channels() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH_FLIGHT, "Flight in progress", NotificationManager.IMPORTANCE_LOW).apply {
            description = "Time left and how far along the flight is"
            setShowBadge(false)
        })
        nm.createNotificationChannel(NotificationChannel(CH_ALERTS, "Takeoff, landing, descent and clearances", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "When the plane takes off, lands, half an hour before the top of descent, and ATC's datalink clearance"
        })
        nm.createNotificationChannel(NotificationChannel(CH_QUIET, "Connected to the PC", NotificationManager.IMPORTANCE_MIN).apply {
            description = "Shown while FSTrack follows your flight with the flight-in-progress notification off"
            setShowBadge(false)
        })
    }

    private fun openApp(view: String? = null, code: Int = 0): PendingIntent = PendingIntent.getActivity(this, code,
        Intent(this, MapActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra(MapActivity.EXTRA_VIEW, view),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    private fun showSamples() {
        val nm = getSystemService(NotificationManager::class.java)
        val (alerts, ongoing) = FlightAlerts.samples(System.currentTimeMillis())
        // Not the real ongoing one: this one can be swiped away, and doesn't replace a flight's.
        nm.notify(ID_SAMPLE_ONGOING, build(ongoing, NotifySettings(), sample = true))
        for (a in alerts) nm.notify(a.id, alert(a))
    }

    /** Send the answer to the PC, off the main thread, and say how it went on the notification. */
    private fun answer(msgId: Int, answer: String, note: Int) {
        val nm = getSystemService(NotificationManager::class.java)
        if (msgId < 0) {  // a test notification
            nm.cancel(note)
            if (!running) stopSelf()
            return
        }
        val pc = Store.load(this) ?: return
        thread(name = "datalink-answer") {
            val error = try {
                Net.datalinkReply(pc, msgId, answer)
                null
            } catch (e: Exception) {
                e.message ?: "Couldn't reach FSTrack on ${pc.name}"
            }
            if (error == null && answer != "STANDBY") nm.cancel(note)
            else nm.notify(note, alert(Alert(note, if (error == null) "STANDBY sent" else "$answer wasn't sent",
                error ?: "Answer from FSTrack's ATC page when you're ready"), view = "atc"))
            if (!running) stopSelf()
        }
    }

    private fun build(o: Ongoing, s: NotifySettings, sample: Boolean = false): Notification {
        val b = builder(if (s.ongoing) CH_FLIGHT else CH_QUIET)
            .setContentIntent(openApp())
            .setOngoing(!sample)
            .setAutoCancel(sample)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_PROGRESS)
        if (!sample) {
            val stop = PendingIntent.getService(this, 1, Intent(this, FlightWatch::class.java).setAction(ACTION_STOP),
                PendingIntent.FLAG_IMMUTABLE)
            b.addAction(Notification.Action.Builder(null, "Stop", stop).build())
        }
        if (Build.VERSION.SDK_INT >= 31) b.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        if (!s.ongoing) return b.setContentTitle("FSTrack is following your flight").setContentText("For takeoff, landing and descent alerts").build()
        b.setContentTitle(o.title).setContentText(o.text)
        if (o.progress != null) b.setProgress(FlightAlerts.PROGRESS_MAX, o.progress, false)
        if (o.endsAtMs != null) {
            b.setShowWhen(true).setWhen(o.endsAtMs).setUsesChronometer(true).setChronometerCountDown(true)
        }
        return b.build()
    }

    private fun builder(channel: String): Notification.Builder = Notification.Builder(this, channel)
        .setSmallIcon(R.drawable.ic_notify)
        .setColor(ConnectActivity.ACCENT)

    /** A datalink message opens the ATC page, where it's shown with its answers. */
    private fun alert(a: Alert, view: String? = if (a.msgId != null) "atc" else null): Notification {
        val b = builder(CH_ALERTS)
            .setContentTitle(a.title)
            .setContentText(a.text)
            .setStyle(Notification.BigTextStyle().bigText(a.text))  // a clearance is several lines
            .setContentIntent(openApp(view, a.id))
            .setAutoCancel(true)
            .setCategory(if (a.msgId != null) Notification.CATEGORY_MESSAGE else Notification.CATEGORY_STATUS)
        if (a.msgId != null) a.answers.forEachIndexed { i, ans ->
            val pi = PendingIntent.getService(this, a.id * 10 + i, Intent(this, FlightWatch::class.java).setAction(ACTION_ANSWER)
                .putExtra(EXTRA_MSG, a.msgId).putExtra(EXTRA_ANSWER, ans).putExtra(EXTRA_NOTE, a.id),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            b.addAction(Notification.Action.Builder(null, ans, pi).build())
        }
        return b.build()
    }

    companion object {
        const val ACTION_STOP = "io.github.hjman65.fstrack.STOP_WATCH"
        const val ACTION_ANSWER = "io.github.hjman65.fstrack.DATALINK_ANSWER"
        private const val ACTION_TEST = "io.github.hjman65.fstrack.TEST_NOTIFICATIONS"
        private const val ID_SAMPLE_ONGOING = 2
        private const val EXTRA_MSG = "msg"
        private const val EXTRA_ANSWER = "answer"
        private const val EXTRA_NOTE = "note"
        private const val CH_FLIGHT = "flight"
        private const val CH_ALERTS = "alerts"
        private const val CH_QUIET = "watching"
        private const val GIVE_UP_MS = 15 * 60_000L

        /** Set by the map while it's on screen. */
        @Volatile var appVisible = false

        fun notificationsAllowed(ctx: Context): Boolean =
            ctx.getSystemService(NotificationManager::class.java).areNotificationsEnabled()

        /** One of each notification, with a made-up flight. Call while the app is on screen. */
        fun showSamples(ctx: Context) {
            ctx.startService(Intent(ctx, FlightWatch::class.java).setAction(ACTION_TEST))
        }

        /** Start following the flight, or stop if there's nothing to show. Call while the app is on screen. */
        fun update(ctx: Context) {
            val wanted = Store.load(ctx) != null && NotifySettings.load(ctx).any && notificationsAllowed(ctx)
            val intent = Intent(ctx, FlightWatch::class.java)
            if (!wanted) ctx.stopService(intent)
            else try {
                ctx.startForegroundService(intent)
            } catch (_: Exception) {
                // Not allowed from the background (Android 12+): it starts next time the app opens.
            }
        }
    }
}
