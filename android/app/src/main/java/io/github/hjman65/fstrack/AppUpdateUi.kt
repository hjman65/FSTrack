package io.github.hjman65.fstrack

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.provider.Settings
import android.util.TypedValue
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import kotlin.concurrent.thread

/**
 * The app's side of updating: "FSTrack x.y is available" (checked on opening, at most every
 * 6 hours, or from Settings), the one-time "allow installing apps" step, download progress,
 * and the result.
 */
class AppUpdateUi(private val activity: Activity) {
    private val prefs = activity.getSharedPreferences("fstrack", Context.MODE_PRIVATE)
    private val current: String = try {
        activity.packageManager.getPackageInfo(activity.packageName, 0).versionName ?: "0"
    } catch (_: Exception) {
        "0"
    }
    private var busy = false
    private var waitingForPermission: AppRelease? = null

    fun version(): String = current

    /** On opening: check quietly, and only offer a version not already put off with "Later". */
    fun autoCheck() {
        val now = System.currentTimeMillis()
        if (now - prefs.getLong("update_checked_at", 0) < AppUpdates.CHECK_INTERVAL_MS) return
        prefs.edit().putLong("update_checked_at", now).apply()
        check(manual = false)
    }

    fun check(manual: Boolean) {
        if (busy) return
        busy = true
        if (manual) toast("Checking for updates…")
        thread(name = "update-check") {
            val result = runCatching { AppUpdates.check(current) }
            activity.runOnUiThread {
                busy = false
                if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
                result.onSuccess { release ->
                    when {
                        release == null -> if (manual) toast("You have the latest version ($current)")
                        manual || prefs.getString("update_dismissed", null) != release.version -> offer(release)
                    }
                }.onFailure { if (manual) toast("Couldn't check for updates: ${it.message}") }
            }
        }
    }

    private fun offer(release: AppRelease) {
        AlertDialog.Builder(activity)
            .setTitle("Update available")
            .setMessage("FSTrack ${release.version} is available for this phone. You have $current.")
            .setPositiveButton("Update now") { _, _ -> start(release) }
            .setNegativeButton("Later") { _, _ -> prefs.edit().putString("update_dismissed", release.version).apply() }
            .setNeutralButton("What's new") { _, _ ->
                runCatching { activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(release.notesUrl))) }
            }
            .show()
    }

    private fun start(release: AppRelease) {
        // Android only lets an app install updates once you've allowed it, per app.
        if (!activity.packageManager.canRequestPackageInstalls()) {
            AlertDialog.Builder(activity)
                .setTitle("Allow FSTrack to install updates")
                .setMessage("Android needs your OK for FSTrack to install its own updates. On the next screen, " +
                    "turn on “Allow from this source”, then come back to FSTrack.")
                .setPositiveButton("Continue") { _, _ ->
                    waitingForPermission = release
                    activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:${activity.packageName}")))
                }
                .setNegativeButton("Cancel", null)
                .show()
            return
        }
        download(release)
    }

    /** Call from onResume: carry on once the permission has been given. */
    fun onResume() {
        val release = waitingForPermission ?: return
        waitingForPermission = null
        if (activity.packageManager.canRequestPackageInstalls()) download(release)
        else toast("FSTrack wasn't allowed to install updates")
    }

    private fun download(release: AppRelease) {
        if (busy) return
        busy = true
        val pad = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, 24f, activity.resources.displayMetrics).toInt()
        val bar = ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal).apply { max = 100 }
        val label = TextView(activity).apply { text = "Downloading FSTrack ${release.version}…" }
        val box = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad / 2, pad, 0)
            addView(label)
            addView(bar)
        }
        val dialog = AlertDialog.Builder(activity).setTitle("Updating FSTrack").setView(box).setCancelable(false).show()
        thread(name = "update-download") {
            val result = runCatching {
                val apk = AppUpdates.download(activity, release, current) { p ->
                    activity.runOnUiThread { bar.progress = (p * 100).toInt() }
                }
                activity.runOnUiThread { label.text = "Installing…" }
                AppUpdates.listener = ::onInstallStatus
                AppUpdates.install(activity, apk)
            }
            activity.runOnUiThread {
                dialog.dismiss()
                busy = false
                result.onFailure { error("Couldn't update FSTrack", it.message ?: "Unknown error") }
            }
        }
    }

    private fun onInstallStatus(status: Int, message: String?, confirm: Intent?) {
        activity.runOnUiThread {
            when (status) {
                PackageInstaller.STATUS_PENDING_USER_ACTION -> confirm?.let {
                    runCatching { activity.startActivity(it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                }
                PackageInstaller.STATUS_SUCCESS -> Unit  // Android closes FSTrack to put the new version in
                PackageInstaller.STATUS_FAILURE_ABORTED -> toast("Update cancelled")
                PackageInstaller.STATUS_FAILURE_CONFLICT, PackageInstaller.STATUS_FAILURE_INCOMPATIBLE ->
                    error("Couldn't install the update", "This copy of FSTrack was signed differently from the update. " +
                        "Uninstall FSTrack, then install FSTrack.apk from the Releases page.\n\n${message ?: ""}".trim())
                else -> error("Couldn't install the update", message ?: "Android didn't say why")
            }
        }
    }

    private fun error(title: String, message: String) {
        if (activity.isFinishing || activity.isDestroyed) return
        AlertDialog.Builder(activity).setTitle(title).setMessage(message).setPositiveButton("OK", null).show()
    }

    private fun toast(text: String) = Toast.makeText(activity, text, Toast.LENGTH_SHORT).show()
}
