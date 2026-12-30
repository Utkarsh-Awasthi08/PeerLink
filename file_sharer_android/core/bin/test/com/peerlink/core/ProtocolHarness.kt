package com.peerlink.core

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File
import java.io.RandomAccessFile
import java.util.Base64

/** Test-only adapter. The real browser engine sends its wire frames over stdin/stdout. */
object ProtocolHarness {
    @JvmStatic fun main(args: Array<String>) {
        require(args.size == 2)
        val role = if (args[0] == "sender") Role.SENDER else Role.RECEIVER
        val path = File(args[1])
        val source = object : Source {
            override val file = SharedFile("b".repeat(32), 0, path.name, path.length())
            override fun open() = path.inputStream()
            override fun checkUnchanged() { check(path.length() == file.size) }
        }
        lateinit var engine: TransferEngine
        var done = false; var failed = false
        fun output(type: String, data: String? = null, message: String? = null) {
            println(JsonObject().apply { addProperty("type", type); data?.let { addProperty("data", it) }; message?.let { addProperty("message", it) } })
            System.out.flush()
        }
        engine = TransferEngine(role, if (role == Role.SENDER) listOf(source) else emptyList(), Wire.CHUNK, send = {
            when (it) {
                is Frame.Binary -> output("binary", Base64.getEncoder().encodeToString(it.bytes))
                is Frame.Control -> output("control", Base64.getEncoder().encodeToString(it.bytes))
            }
        }, event = {
            when (it) {
                is TransferEvent.Manifest -> engine.request(object : Destination {
                    override val file = it.files.single()
                    private val storage = RandomAccessFile(path, "rw")
                    override var offset = 0L
                    override var checkpointOffset = 0L
                    override var checkpointHash = Wire.ZERO
                    override fun write(bytes: ByteArray) { storage.write(bytes); offset += bytes.size }
                    override fun checkpoint(hash: String) { storage.fd.sync(); checkpointOffset = offset; checkpointHash = hash }
                    override fun rewind() { storage.setLength(checkpointOffset); storage.seek(checkpointOffset); offset = checkpointOffset }
                    override fun publish(): String { storage.close(); return path.absolutePath }
                    override fun discard() { storage.close(); path.delete() }
                })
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
