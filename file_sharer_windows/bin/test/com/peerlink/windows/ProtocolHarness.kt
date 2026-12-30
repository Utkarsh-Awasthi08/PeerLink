package com.peerlink.windows

import com.peerlink.core.*

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.nio.file.Path
import java.util.Base64

/** Test-only adapter. The real browser engine sends its wire frames over stdin/stdout. */
object ProtocolHarness {
    @JvmStatic fun main(args: Array<String>) {
        require(args.size == 2)
        val role = if (args[0] == "sender") Role.SENDER else Role.RECEIVER
        val path = Path.of(args[1])
        val source = if (role == Role.SENDER) DesktopSource(path, 0) else null
        lateinit var engine: TransferEngine
        var done = false; var failed = false
        fun output(type: String, data: String? = null, message: String? = null) {
            println(JsonObject().apply { addProperty("type", type); data?.let { addProperty("data", it) }; message?.let { addProperty("message", it) } })
            System.out.flush()
        }
        engine = TransferEngine(role, listOfNotNull(source), Wire.CHUNK, send = {
            when (it) {
                is Frame.Binary -> output("binary", Base64.getEncoder().encodeToString(it.bytes))
                is Frame.Control -> output("control", Base64.getEncoder().encodeToString(it.bytes))
            }
        }, event = {
            when (it) {
                is TransferEvent.Manifest -> engine.request(DesktopDestination(it.files.single(), path))
                is TransferEvent.Completed -> done = true
                is TransferEvent.Failed -> { failed = true; output("error", message = it.message) }
                else -> Unit
            }
        })
        if (role == Role.SENDER) engine.announce()
        while (!done && !failed) {
            val line = readlnOrNull() ?: break
            val frame = JsonParser.parseString(line).asJsonObject
            val bytes = Base64.getDecoder().decode(frame.string("data"))
            engine.input(if (frame.string("type") == "binary") Frame.Binary(bytes) else Frame.Control(bytes))
            engine.tick()
        }
        if (done) output("done") else kotlin.system.exitProcess(1)
    }
}
