package io.github.hjman65.fstrack

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/** A newer FSTrack.apk on GitHub. */
data class AppRelease(val version: String, val notesUrl: String, val apkUrl: String, val size: Long, val sha256: String)

/**
 * Updates the app from FSTrack's GitHub releases, like FSTrack.exe updates itself:
 * check the latest release, download FSTrack.apk, check it against the SHA-256 GitHub publishes
 * for it (and that it really is this app, at that version), then hand it to Android's installer.
 * Android also checks it's signed with the same key as the installed app.
 */
object AppUpdates {
    const val REPO = "hjman65/FSTrack"
    const val ASSET = "FSTrack.apk"
    const val CHECK_INTERVAL_MS = 6 * 3600 * 1000L
    const val ACTION_INSTALL_STATUS = "io.github.hjman65.fstrack.INSTALL_STATUS"

    /** Told how an install went; set by the screen that started it. */
    @Volatile
    var listener: ((status: Int, message: String?, confirm: Intent?) -> Unit)? = null

    /** "v1.2.3" -> [1, 2, 3]. Anything after the numbers (e.g. "-beta") is ignored. */
    fun parseVersion(v: String): List<Int> {
        val m = Regex("""v?(\d+(?:\.\d+)*)""").find(v.trim()) ?: return listOf(0)
        return m.groupValues[1].split(".").map { it.toIntOrNull() ?: 0 }
    }

    fun isNewer(latest: String, current: String): Boolean {
        val a = parseVersion(latest)
        val b = parseVersion(current)
        for (i in 0 until maxOf(a.size, b.size)) {
            val x = a.getOrElse(i) { 0 }
            val y = b.getOrElse(i) { 0 }
            if (x != y) return x > y
        }
        return false
    }

    /** The release in GitHub's "latest release" JSON, if it's newer and has a verifiable APK. */
    fun releaseFrom(json: JSONObject, current: String): AppRelease? {
        val tag = json.optString("tag_name")
        if (!isNewer(tag, current)) return null
        val assets = json.optJSONArray("assets") ?: return null
        for (i in 0 until assets.length()) {
            val a = assets.getJSONObject(i)
            if (a.optString("name") != ASSET) continue
            val url = a.optString("browser_download_url")
            val sha = a.optString("digest").removePrefix("sha256:").lowercase()
            if (!url.startsWith("https://") || !Regex("[0-9a-f]{64}").matches(sha)) return null
            return AppRelease(tag.removePrefix("v"), json.optString("html_url"), url, a.optLong("size", -1), sha)
        }
        return null
    }

    /** Blocking. The newer release, or null if this is the latest. Throws if GitHub can't be reached. */
    fun check(current: String): AppRelease? {
        val c = open("https://api.github.com/repos/$REPO/releases/latest", current)
        try {
            if (c.responseCode != 200) throw IOException("GitHub answered ${c.responseCode}")
            return releaseFrom(JSONObject(c.inputStream.bufferedReader().use { it.readText() }), current)
        } finally {
            c.disconnect()
        }
    }

    /** Blocking. Downloads and verifies the APK; [progress] gets 0..1. */
    fun download(context: Context, release: AppRelease, current: String, progress: (Float) -> Unit): File {
        val dir = File(context.cacheDir, "updates").apply { mkdirs() }
        dir.listFiles()?.forEach { it.delete() }
        val file = File(dir, ASSET)
        val digest = MessageDigest.getInstance("SHA-256")
        val c = open(release.apkUrl, current)
        try {
            if (c.responseCode != 200) throw IOException("Download failed: ${c.responseCode}")
            val total = if (release.size > 0) release.size else c.contentLengthLong
            var done = 0L
            c.inputStream.use { input ->
                file.outputStream().use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        out.write(buf, 0, n)
                        digest.update(buf, 0, n)
                        done += n
                        if (total > 0) progress((done.toFloat() / total).coerceIn(0f, 1f))
                    }
                }
            }
        } finally {
            c.disconnect()
        }
        val hex = digest.digest().joinToString("") { "%02x".format(it) }
        if (hex != release.sha256) {
            file.delete()
            throw IOException("The download doesn't match the release (SHA-256 mismatch). Try again later.")
        }
        @Suppress("DEPRECATION")
        val info = context.packageManager.getPackageArchiveInfo(file.path, 0)
        if (info == null || info.packageName != context.packageName || info.versionName != release.version) {
            file.delete()
            throw IOException("The download isn't FSTrack ${release.version}.")
        }
        return file
    }

    /** Hands the APK to Android's installer. The result arrives in [InstallReceiver]. */
    fun install(context: Context, apk: File) {
        val installer = context.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(context.packageName)
            // Android 12+: once FSTrack installed its own update, later ones can skip the prompt.
            if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val id = installer.createSession(params)
        installer.openSession(id).use { session ->
            apk.inputStream().use { input ->
                session.openWrite(ASSET, 0, apk.length()).use { out ->
                    input.copyTo(out)
                    session.fsync(out)
                }
            }
            val intent = Intent(context, InstallReceiver::class.java).setAction(ACTION_INSTALL_STATUS)
            // Mutable: the installer adds the status to it.
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
            session.commit(PendingIntent.getBroadcast(context, id, intent, flags).intentSender)
        }
    }

    private fun open(url: String, current: String): HttpURLConnection =
        (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 15000
            readTimeout = 30000
            instanceFollowRedirects = true  // release downloads redirect to GitHub's file host
            setRequestProperty("User-Agent", "FSTrack-Android/$current")
            setRequestProperty("Accept", "application/vnd.github+json")
        }
}

/** Android's installer reports back here: ask the user to confirm, or say how it went. */
class InstallReceiver : BroadcastReceiver() {
    @Suppress("DEPRECATION")
    override fun onReceive(context: Context, intent: Intent) {
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
        val confirm = if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
            else intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
        } else null
        val listener = AppUpdates.listener
        if (listener != null) {
            listener(status, message, confirm)
        } else if (confirm != null) {
            context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }
}
