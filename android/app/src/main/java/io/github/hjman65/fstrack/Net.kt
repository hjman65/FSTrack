package io.github.hjman65.fstrack

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONObject
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.SocketTimeoutException
import java.net.URL

/** The PC this phone is paired with. */
data class PairedPc(val id: String, val name: String, val host: String, val port: Int, val token: String) {
    val baseUrl: String get() = baseUrl(host, port)
}

/** An FSTrack PC that answered on the local network. */
data class FoundPc(val id: String, val name: String, val host: String, val port: Int)

/** FSTrack on the PC said no. [status] is the HTTP status: 401 means this phone isn't paired (any more). */
class PairException(message: String, val status: Int = 0) : Exception(message)

fun baseUrl(host: String, port: Int): String = "http://${if (':' in host) "[$host]" else host}:$port/"

/** Remembers the paired PC. Kept in app-private storage, and not backed up (see the manifest). */
object Store {
    private const val PREFS = "fstrack"

    /** All of the app's settings live here (pairing, notifications, updates). */
    fun prefs(ctx: Context): SharedPreferences = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun load(ctx: Context): PairedPc? {
        val p = prefs(ctx)
        val token = p.getString("token", null) ?: return null
        val host = p.getString("host", null) ?: return null
        return PairedPc(p.getString("id", "") ?: "", p.getString("name", "your PC") ?: "your PC", host,
            p.getInt("port", Net.DEFAULT_PORT), token)
    }

    fun save(ctx: Context, pc: PairedPc) {
        prefs(ctx).edit()
            .putString("id", pc.id).putString("name", pc.name).putString("host", pc.host)
            .putInt("port", pc.port).putString("token", pc.token).apply()
    }

    fun clear(ctx: Context) {
        prefs(ctx).edit()
            .remove("id").remove("name").remove("host").remove("port").remove("token").apply()
    }

    /** Chose "Use without a PC": the map opens on its own instead of asking to connect. */
    fun isStandalone(ctx: Context): Boolean =
        prefs(ctx).getBoolean("standalone", false)

    fun setStandalone(ctx: Context, on: Boolean) {
        prefs(ctx).edit().putBoolean("standalone", on).apply()
    }
}

/** Talking to FSTrack on the PC. All of these block: call them off the main thread. */
object Net {
    /** FSTrack's phone listener: the PC program's port (8787) + 1. */
    const val DEFAULT_PORT = 8788
    private const val DISCOVERY_REQUEST = "FSTRACK-DISCOVER-1"
    private const val TIMEOUT_MS = 4000

    /** Broadcast on every local network this phone is on, and collect the FSTrack PCs that answer. */
    fun discover(waitMs: Long = 1500): List<FoundPc> {
        val found = LinkedHashMap<String, FoundPc>()
        try {
            DatagramSocket().use { socket ->
                socket.broadcast = true
                socket.soTimeout = 250
                val msg = DISCOVERY_REQUEST.toByteArray()
                val targets = broadcastAddresses() + InetAddress.getByName("255.255.255.255")
                repeat(2) {  // Wi-Fi drops the odd broadcast
                    for (t in targets) {
                        try {
                            socket.send(DatagramPacket(msg, msg.size, t, DEFAULT_PORT))
                        } catch (_: IOException) {
                        }
                    }
                }
                val buf = ByteArray(1024)
                val deadline = System.currentTimeMillis() + waitMs
                while (System.currentTimeMillis() < deadline) {
                    val packet = DatagramPacket(buf, buf.size)
                    try {
                        socket.receive(packet)
                    } catch (_: SocketTimeoutException) {
                        continue
                    }
                    try {
                        val j = JSONObject(String(packet.data, 0, packet.length))
                        if (j.optString("app") != "fstrack") continue
                        val id = j.optString("id")
                        found[id] = FoundPc(id, j.optString("name", "FSTrack PC"), packet.address.hostAddress ?: continue,
                            j.optInt("port", DEFAULT_PORT))
                    } catch (_: Exception) {
                    }
                }
            }
        } catch (_: IOException) {
        }
        return found.values.toList()
    }

    private fun broadcastAddresses(): List<InetAddress> = try {
        NetworkInterface.getNetworkInterfaces().toList()
            .filter { it.isUp && !it.isLoopback }
            .flatMap { it.interfaceAddresses.mapNotNull { a -> a.broadcast } }
    } catch (_: Exception) {
        emptyList()
    }

    /** FSTrack's hello: its id and name, and whether [token] is still paired. */
    fun hello(host: String, port: Int, token: String? = null): JSONObject =
        request("GET", baseUrl(host, port) + "api/phone/hello", null, token)

    fun pair(host: String, port: Int, code: String, device: String): PairedPc {
        val body = JSONObject().put("code", code).put("device", device)
        val j = request("POST", baseUrl(host, port) + "api/phone/pair", body, null)
        return PairedPc(j.getString("server_id"), j.optString("name", "your PC"), host, port, j.getString("token"))
    }

    /** What the flight notifications need: phase, events, time left, top of descent (see FlightWatch). */
    fun brief(pc: PairedPc): JSONObject = request("GET", pc.baseUrl + "api/brief", null, pc.token)

    /** Answer a datalink message from ATC (WILCO, UNABLE...) through FSTrack on the PC. */
    fun datalinkReply(pc: PairedPc, id: Int, answer: String) {
        request("POST", pc.baseUrl + "api/acars/reply", JSONObject().put("id", id).put("answer", answer), pc.token)
    }

    private fun request(method: String, url: String, body: JSONObject?, token: String?): JSONObject {
        val c = URL(url).openConnection() as HttpURLConnection
        try {
            c.requestMethod = method
            c.connectTimeout = TIMEOUT_MS
            c.readTimeout = TIMEOUT_MS
            if (token != null) c.setRequestProperty("X-FSTrack-Token", token)
            if (body != null) {
                c.doOutput = true
                c.setRequestProperty("Content-Type", "application/json")
                c.outputStream.use { it.write(body.toString().toByteArray()) }
            }
            val code = c.responseCode
            val text = (if (code < 400) c.inputStream else c.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
            if (code >= 400) {
                val detail = try { JSONObject(text).optString("detail") } catch (_: Exception) { "" }
                throw PairException(detail.ifEmpty { "FSTrack answered with error $code" }, code)
            }
            val j = JSONObject(text)
            if (j.optString("app", "fstrack") != "fstrack") throw PairException("That isn't FSTrack")
            return j
        } finally {
            c.disconnect()
        }
    }

    /** "192.168.1.20", "192.168.1.20:8788" or "[fe80::1]:8788" -> host and port. */
    fun parseAddress(text: String): Pair<String, Int>? {
        val t = text.trim().removePrefix("http://").trimEnd('/')
        if (t.isEmpty()) return null
        if (t.startsWith("[")) {
            val end = t.indexOf(']')
            if (end < 0) return null
            val port = t.substring(end + 1).removePrefix(":").ifEmpty { "$DEFAULT_PORT" }.toIntOrNull() ?: return null
            return t.substring(1, end) to port
        }
        val parts = t.split(":")
        return when (parts.size) {
            1 -> parts[0] to DEFAULT_PORT
            2 -> parts[1].toIntOrNull()?.takeIf { it in 1..65535 }?.let { parts[0] to it }
            else -> null
        }
    }
}
