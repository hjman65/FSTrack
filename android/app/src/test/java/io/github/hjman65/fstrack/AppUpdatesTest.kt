package io.github.hjman65.fstrack

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AppUpdatesTest {
    @Test
    fun comparesVersions() {
        assertTrue(AppUpdates.isNewer("v0.10.2", "0.10.1"))
        assertTrue(AppUpdates.isNewer("v0.10.0", "0.9.0"))  // not a string comparison
        assertTrue(AppUpdates.isNewer("1.0", "0.99.99"))
        assertFalse(AppUpdates.isNewer("v0.10.1", "0.10.1"))
        assertFalse(AppUpdates.isNewer("v0.10", "0.10.0"))
        assertFalse(AppUpdates.isNewer("v0.9.9", "0.10.0"))
        assertEquals(listOf(1, 2, 3), AppUpdates.parseVersion("v1.2.3-beta"))
        assertEquals(listOf(0), AppUpdates.parseVersion("nonsense"))
    }

    private val sha = "a".repeat(64)

    private fun release(tag: String, vararg assets: String) = JSONObject("""
        {"tag_name": "$tag", "html_url": "https://github.com/hjman65/FSTrack/releases/tag/$tag",
         "assets": [${assets.joinToString(",")}]}""")

    private fun asset(name: String, digest: String? = "sha256:$sha", url: String = "https://github.com/x/$name") =
        """{"name": "$name", "size": 123, "browser_download_url": "$url"${if (digest != null) ", \"digest\": \"$digest\"" else ""}}"""

    @Test
    fun readsTheLatestRelease() {
        val r = AppUpdates.releaseFrom(release("v0.11.0", asset("FSTrack.exe"), asset("FSTrack.apk")), "0.10.2")!!
        assertEquals("0.11.0", r.version)
        assertEquals("https://github.com/x/FSTrack.apk", r.apkUrl)
        assertEquals(sha, r.sha256)
        assertEquals(123L, r.size)
    }

    @Test
    fun ignoresReleasesItCantUseOrVerify() {
        assertNull(AppUpdates.releaseFrom(release("v0.10.2", asset("FSTrack.apk")), "0.10.2"))  // not newer
        assertNull(AppUpdates.releaseFrom(release("v0.11.0", asset("FSTrack.exe")), "0.10.2"))  // no APK
        assertNull(AppUpdates.releaseFrom(release("v0.11.0", asset("FSTrack.apk", digest = null)), "0.10.2"))
        assertNull(AppUpdates.releaseFrom(release("v0.11.0", asset("FSTrack.apk", digest = "md5:abc")), "0.10.2"))
        assertNull(AppUpdates.releaseFrom(release("v0.11.0", asset("FSTrack.apk", url = "http://x/FSTrack.apk")), "0.10.2"))
    }
}
