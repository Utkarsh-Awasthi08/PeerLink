package com.peerlink.android

import com.google.gson.*
import com.peerlink.core.*
import okhttp3.*
import okio.ByteString
import java.util.concurrent.Executor
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

data class IceServer(val urls: List<String>, val username: String = "", val credential: String = "") {
    companion object {
        val stun = listOf(IceServer(listOf("stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302")))
        private val cloudStun = Regex("stun:stun\\.cloudflare\\.com:(3478|443)")
        private val cloudTurn = Regex("(turn:turn\\.cloudflare\\.com:(3478|443|80)\\?transport=(udp|tcp)|turns:turn\\.cloudflare\\.com:(5349|443)\\?transport=tcp)")
        fun parse(value: JsonElement?): List<IceServer> = runCatching {
            val entries = value!!.asJsonArray
            require(entries.size() in 1..4)
            val list = entries.map { e ->
                val obj = e.asJsonObject
                val urls = obj.getAsJsonArray("urls").map { require(it.isJsonPrimitive && it.asJsonPrimitive.isString); it.asString }
                require(urls.size in 1..12)
                when {
                    urls.all(cloudStun::matches) -> IceServer(urls)
                    urls.all(cloudTurn::matches) -> {
                        val user = obj.string("username"); val pass = obj.string("credential")
                        require(user.isNotBlank() && user.length <= 256 && pass.isNotBlank() && pass.length <= 512)
                        IceServer(urls, user, pass)
                    }
                    else -> error("Invalid ICE server.")
                }
            }
            require(list.any { it.username.isNotEmpty() }); list
        }.getOrDefault(emptyList())
    }
}
class Signaling(
    private val executor: Executor, private val room: String, private val role: Role,
    private val onOpen: () -> Unit, private val onMessage: (JsonObject) -> Unit, private val onClose: (String) -> Unit
) {
    companion object {
        private const val URL = "wss://peerlink-backend-fl6p.onrender.com/signaling"
        private const val ORIGIN = "https://p2p-peer-link.vercel.app"
        private val client = OkHttpClient.Builder().connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS).writeTimeout(20, TimeUnit.SECONDS).build()
    }
    private var socket: WebSocket? = null
    var isOpen = false
        private set
    private val incoming = AtomicInteger()
    private fun post(block: () -> Unit) {
        try { executor.execute(block) } catch (_: RejectedExecutionException) { /* stopped session */ }
    }
    fun open() {
        val req = Request.Builder().url(URL).header("Origin", ORIGIN).build()
        socket = client.newWebSocket(req, object: WebSocketListener() {
            override fun onOpen(ws: WebSocket, response: Response) = post {
                if (socket === ws) { isOpen = true; onOpen() }
            }
            override fun onMessage(ws: WebSocket, text: String) {
                if (text.length > 65_536 || incoming.incrementAndGet() > 128) {
                    ws.cancel(); return
                }
                post {
                    incoming.decrementAndGet()
                    if (socket !== ws) return@post
                    val parsed = runCatching {
                        require(text.toByteArray().size <= 65_536)
                        Wire.parseObject(text.toByteArray()).also {
                            it.string("type"); require(it.string("code") == room)
                            require(it.string("role") in listOf("sender", "receiver", "server"))
                        }
                    }.getOrNull()
                    if (parsed == null) fail("Invalid signaling message.") else onMessage(parsed)
                }
            }
            override fun onMessage(ws: WebSocket, bytes: ByteString) { ws.cancel() }
            override fun onClosing(ws: WebSocket, code: Int, reason: String) { ws.close(1000, null) }
            override fun onClosed(ws: WebSocket, code: Int, reason: String) = post {
                if (socket === ws) fail("Signaling closed. Check your network or invite.")
            }
            override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) = post {
                if (socket === ws) fail("Cannot reach signaling server. Check your internet connection.")
            }
        })
    }
    fun send(type: String, payload: JsonElement? = null): Boolean {
        val ws = socket ?: return false
        if (!isOpen || ws.queueSize() > 256 * 1024) return false
        val text = JsonObject().apply {
            addProperty("type", type); addProperty("code", room); addProperty("role", role.wire)
            payload?.let { add("payload", it) }
        }.toString()
        return text.toByteArray().size <= 65_536 && ws.send(text)
    }
    private fun fail(reason: String) { close(); onClose(reason) }
    fun close() { val old = socket; socket = null; isOpen = false; old?.close(1000, null) }
}
