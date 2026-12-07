package io.github.hjman65.fstrack

import android.content.Context
import android.net.Uri
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import com.chaquo.python.PyObject
import com.chaquo.python.Python
import com.chaquo.python.android.AndroidPlatform
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import kotlin.concurrent.thread

/**
 * FSTrack without a PC. The WebView loads https://appassets.androidplatform.net/ (a name
 * reserved for apps serving their own files, never fetched from the internet) and this class
 * answers those requests:
 *
 * - "/" and "/static/..." from the web page bundled in the APK (FSTrack's fstrack/static), and
 * - "/api/..." by calling fstrack.standalone (Python, via Chaquopy), the same code the PC runs
 *   for weather, VATSIM, airports, diagrams and SimBrief.
 *
 * Everything else (map tiles and so on) goes to the network as usual.
 */
class LocalServer(private val context: Context) {
    private val api: PyObject by lazy {
        if (!Python.isStarted()) Python.start(AndroidPlatform(context))
        val dataDir = File(context.filesDir, "fstrack").absolutePath
        Python.getInstance().getModule("fstrack.standalone").callAttr("StandaloneApi", dataDir)
    }

    /** Start Python in the background, so the map's first request doesn't wait for it. */
    fun warmUp() {
        thread(name = "python-start") { runCatching { api } }
    }

    fun serve(request: WebResourceRequest): WebResourceResponse? {
        val url = request.url
        if (url.scheme != "https" || url.host != HOST) return null
        val path = url.path ?: "/"
        return when {
            path == "/" || path == "/index.html" -> asset("index.html")
            path.startsWith("/static/") -> asset(path.removePrefix("/static/"))
            path.startsWith("/api/") -> callApi(request, path, url.encodedQuery ?: "")
            else -> text(404, "not found")
        }
    }

    private fun asset(name: String): WebResourceResponse {
        if (name.split('/').any { it == ".." || it.isEmpty() }) return text(404, "not found")
        return try {
            val stream = context.assets.open(name)
            WebResourceResponse(mimeType(name), "utf-8", 200, "OK", mapOf("Cache-Control" to "no-cache"), stream)
        } catch (_: IOException) {
            text(404, "not found")
        }
    }

    private fun callApi(request: WebResourceRequest, path: String, query: String): WebResourceResponse {
        // The WebView doesn't show us request bodies: the page sends them in a header instead.
        val body = request.requestHeaders.entries.firstOrNull { it.key.equals("X-FSTrack-Body", ignoreCase = true) }
            ?.value?.let { Uri.decode(it) }
        return try {
            val r = api.callAttr("handle", request.method, path, query, body).asList()
            val status = r[0].toInt()
            val type = r[1].toString()
            val headers = mutableMapOf("Cache-Control" to "no-store")
            for ((k, v) in r[3].asMap()) headers[k.toString()] = v.toString()
            WebResourceResponse(type, "utf-8", status, reason(status), headers,
                ByteArrayInputStream(r[2].toString().toByteArray(Charsets.UTF_8)))
        } catch (e: Exception) {
            text(500, "FSTrack couldn't answer: ${e.message}")
        }
    }

    private fun text(status: Int, message: String) = WebResourceResponse("text/plain", "utf-8", status, reason(status),
        mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(message.toByteArray(Charsets.UTF_8)))

    companion object {
        const val HOST = "appassets.androidplatform.net"
        const val BASE_URL = "https://$HOST/"

        // WebResourceResponse refuses an empty reason phrase.
        fun reason(status: Int): String = when (status) {
            200 -> "OK"
            400 -> "Bad Request"
            404 -> "Not Found"
            405 -> "Method Not Allowed"
            422 -> "Unprocessable Content"
            503 -> "Service Unavailable"
            else -> if (status < 400) "OK" else "Error"
        }

        fun mimeType(name: String): String = when (name.substringAfterLast('.', "").lowercase()) {
            "html" -> "text/html"
            "js" -> "text/javascript"
            "css" -> "text/css"
            "json" -> "application/json"
            "svg" -> "image/svg+xml"
            "png" -> "image/png"
            "ico" -> "image/x-icon"
            else -> "application/octet-stream"
        }
    }
}
