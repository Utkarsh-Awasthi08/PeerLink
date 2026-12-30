package com.peerlink.core

import com.google.gson.JsonObject
import java.io.InputStream
import java.util.UUID

sealed interface TransferEvent {
    data class Manifest(val files: List<SharedFile>): TransferEvent
    data class Started(val file: SharedFile): TransferEvent
    data class Progress(val file: SharedFile, val bytes: Long): TransferEvent
    data class Completed(val file: SharedFile, val saved: String?): TransferEvent
    data object Cancelled: TransferEvent
    data class Paused(val paused: Boolean): TransferEvent
    data class Failed(val message: String, val recoverable: Boolean): TransferEvent
    data class PeerEnded(val reason: String): TransferEvent
    data object EndAcknowledged: TransferEvent
}
class TransportInterrupted(message: String): Exception(message)

/** All methods must run on one serial executor. Only a bounded block and window are retained. */
class TransferEngine(
    private val role: Role, private var sources: List<Source> = emptyList(),
    private val sendChunk: Int = 65_536, private val timeout: Long = 30_000,
    private val now: () -> Long = { System.nanoTime() / 1_000_000 },
    private val send: (Frame) -> Unit, private val event: (TransferEvent) -> Unit
) {
    private enum class Phase { PREFIX, READY, STREAMING, COMPLETE }
    private class Sending(val source: Source, val input: InputStream, val start: Long, val requestedHash: String,
                          val chunk: Int, val window: Int, val started: Long) {
        var phase = Phase.PREFIX; var prefix = 0L; var hash = Wire.ZERO
        var sent = start; var acked = start; var block = ByteArray(0); var blockOffset = 0
        var checked = 0L; var lastReport = 0L
        fun close() { runCatching { input.close() }; block = ByteArray(0) }
    }
    private class Receiving(val dest: Destination) {
        var chunk = 0; val block = ByteArray(Wire.BLOCK); var used = 0
        var checked = -1L; var elapsed = -1L; var reportedComplete = false
    }
    var manifest = if (role == Role.SENDER) Wire.validate(sources.map { it.file }) else emptyList()
        private set
    private var sending: Sending? = null
    private var receiving: Receiving? = null
    private var drain: String? = null
    private var paused = false
    private var deadline: Long? = null
    private var endToken: String? = null
    private var endDeadline: Long? = null
    private var closed = false
    val active: Boolean get() = sending != null || receiving != null || drain != null
    val outstanding: Long get() = sending?.let { it.sent - it.acked } ?: 0
    private fun emit(m: JsonObject) = send(Wire.encode(m))
    private fun touch() { deadline = if (paused) null else now() + timeout }
    fun addSources(additions: List<Source>) {
        require(role == Role.SENDER && !closed && !active) { "Wait until the current transfer finishes." }
        val combined = sources + additions
        val files = Wire.validate(combined.map { it.file })
        sources = combined; manifest = files; announce()
    }
    fun setPaused(value: Boolean) {
        if (role != Role.SENDER || sending == null || closed || paused == value) return
        paused = value; touch()
        emit(message(if (value) "pause" else "resume", sending?.source?.file?.id))
        event(TransferEvent.Paused(value))
        if (!value) pump()
    }
    fun announce() { if (!closed && role == Role.SENDER) emit(message("manifest").apply { add("files", Wire.manifest(manifest)) }) }
    fun request(d: Destination) {
        require(!closed && role == Role.RECEIVER && !active && d.file in manifest) { "No matching file or another transfer is active." }
        d.rewind(); require(Wire.checkpoint(d.offset, d.file.size, d.checkpointHash))
        receiving = Receiving(d); paused = false; touch()
        try {
            emit(message("request", d.file.id, d.offset).apply {
                addProperty("index", d.file.index); addProperty("hash", d.checkpointHash); addProperty("windowChunks", Wire.WINDOW)
            })
            event(TransferEvent.Started(d.file)); event(TransferEvent.Progress(d.file, d.offset))
        } catch (e: Exception) { receiving = null; deadline = null; d.discard(); throw e }
    }
    fun tick() {
        if (closed) return
        if (endDeadline?.let { now() >= it } == true) {
            endToken = null; endDeadline = null; event(TransferEvent.EndAcknowledged); return
        }
        if (deadline?.let { now() >= it } == true) {
            fail(TransportInterrupted("Transfer timed out. Retry to resume."), drain == null); return
        }
        if (!paused && sending != null) protect { pump() }
    }
    fun input(frame: Frame) {
        if (!closed) protect {
            when (frame) {
                is Frame.Control -> control(Wire.decode(frame.bytes))
                is Frame.Binary -> receive(frame.bytes)
            }
        }
    }
    private inline fun protect(block: () -> Unit) {
        try { block() } catch (e: Exception) { fail(e, e is TransportInterrupted && drain == null) }
    }
    private fun fail(e: Exception, recoverable: Boolean) {
        if (recoverable) { paused = true; deadline = null } else detach(false)
        event(TransferEvent.Failed(e.message ?: "Transfer failed.", recoverable))
    }
    private fun clearActive() {
        sending?.close(); sending = null
        receiving?.dest?.discard(); receiving = null; paused = false
    }
    fun cancel() {
        if (closed || drain != null) return
        val id = sending?.source?.file?.id ?: receiving?.dest?.file?.id ?: return
        protect {
            clearActive(); drain = id; touch()
            emit(message("cancel", id)); event(TransferEvent.Cancelled)
        }
    }
    fun endSession(reason: String) {
        if (closed || endToken != null) return
        require(reason in listOf("kick", "disconnect"))
        clearActive(); deadline = null
        val token = UUID.randomUUID().toString(); endToken = token; endDeadline = now() + 1500
        try { emit(message("session_end").apply { addProperty("token", token); addProperty("reason", reason) }) }
        catch (_: Exception) { endToken = null; endDeadline = null; event(TransferEvent.EndAcknowledged) }
    }
    fun detach(preserve: Boolean): Destination? {
        closed = true; sending?.close(); sending = null; drain = null; deadline = null; endDeadline = null
        val d = receiving?.dest; receiving = null
        if (d != null && preserve) {
            try { d.rewind(); return d } catch (_: Exception) { d.discard() }
        } else d?.discard()
        return null
    }
    private fun report(s: Sending, complete: Boolean) {
        emit(message("preparing", s.source.file.id).apply {
            add("checksumProgress", JsonObject().apply {
                addProperty("checkedBytes", s.checked); addProperty("totalBytes", s.source.file.size)
                addProperty("elapsedMs", (now() - s.started).coerceAtLeast(0)); addProperty("complete", complete)
            })
        })
        s.lastReport = now()
    }
    private fun begin(m: JsonObject) {
        require(role == Role.SENDER && !active) { "Unexpected file request." }
        val source = sources.firstOrNull { it.file.id == m.string("id") && it.file.index == m.number("index") }
            ?: error("Unknown file.")
        val offset = m.number("offset"); val hash = m.string("hash"); val window = m.number("windowChunks")
        require(Wire.checkpoint(offset, source.file.size, hash) && window in 1L..Wire.WINDOW.toLong() && sendChunk in Wire.CHUNKS) { "Invalid file request." }
        source.checkUnchanged()
        val s = Sending(source, source.open(), offset, hash, sendChunk, window.toInt(), now())
        sending = s; paused = false; touch()
        event(TransferEvent.Started(source.file)); event(TransferEvent.Progress(source.file, offset))
        report(s, false); pump()
    }
    private fun readBlock(s: Sending, length: Int): ByteArray {
        val data = ByteArray(length); var read = 0
        while (read < length) {
            val n = s.input.read(data, read, length - read)
            require(n > 0) { "Source file changed or could not be read." }; read += n
        }
        s.hash = Wire.chain(s.hash, data); s.checked += length
        return data
    }
    private fun pump() {
        val s = sending ?: return
        if (paused || endToken != null) return
        val file = s.source.file
        if (s.phase == Phase.PREFIX) {
            if (s.prefix < s.start) {
                val n = minOf(Wire.BLOCK.toLong(), s.start - s.prefix).toInt()
                readBlock(s, n); s.prefix += n; touch()
                if (now() - s.lastReport >= 500 && s.prefix < file.size) report(s, false)
                if (s.prefix < s.start) return
            }
            require(s.hash == s.requestedHash) { "Resume checksum does not match source." }
            if (s.start == file.size) report(s, true)
            s.phase = Phase.READY; touch()
            emit(message("metadata", file.id, s.start).apply {
                addProperty("name", file.name); addProperty("size", file.size); addProperty("algorithm", Wire.ALGORITHM)
                addProperty("prefixHash", s.hash); addProperty("chunkSize", s.chunk)
            }); return
        }
        if (s.phase != Phase.STREAMING) return
        while (s.sent < file.size) {
            val n = minOf(s.chunk.toLong(), file.size - s.sent).toInt()
            if (s.sent - s.acked + n > s.window.toLong() * s.chunk) break
            if (s.blockOffset == s.block.size) {
                s.block = readBlock(s, minOf(Wire.BLOCK.toLong(), file.size - s.sent).toInt()); s.blockOffset = 0
                if (s.sent == s.start || s.checked == file.size || now() - s.lastReport >= 500) report(s, s.checked == file.size)
            }
            val frame = s.block.copyOfRange(s.blockOffset, s.blockOffset + n)
            s.blockOffset += n; s.sent += n
            send(Frame.Binary(frame))
            if (s.blockOffset == s.block.size) { s.block = ByteArray(0); s.blockOffset = 0 }
        }
        if (s.sent == file.size && s.acked == file.size) {
            s.source.checkUnchanged()
            s.phase = Phase.COMPLETE; touch()
            emit(message("eof", file.id).apply { addProperty("checksum", s.hash) })
        }
    }
    private fun receive(bytes: ByteArray) {
        if (drain != null || endToken != null) return
        val r = receiving ?: error("Unexpected binary frame.")
        val d = r.dest
        val expected = minOf(r.chunk.toLong(), d.file.size - d.offset)
        require(expected > 0 && bytes.size.toLong() == expected && r.used + bytes.size <= Wire.BLOCK) { "Invalid chunk length." }
        d.write(bytes); bytes.copyInto(r.block, r.used); r.used += bytes.size
        if (r.used == Wire.BLOCK || d.offset == d.file.size) {
            d.checkpoint(Wire.chain(d.checkpointHash, r.block, r.used)); r.used = 0
        }
        touch(); emit(message("ack", d.file.id, d.offset)); event(TransferEvent.Progress(d.file, d.offset))
    }
    private fun control(m: JsonObject) {
        val type = m.string("type")
        when (type) {
            "session_end" -> {
                val token = m.string("token"); val reason = m.string("reason")
                require(UUID.fromString(token).toString() == token && reason in listOf("kick", "disconnect"))
                emit(message("session_end_ack").apply { addProperty("token", token) })
                detach(false); event(TransferEvent.PeerEnded(reason)); return
            }
            "session_end_ack" -> {
                if (endToken != null && endToken == m.string("token")) {
                    endToken = null; endDeadline = null; event(TransferEvent.EndAcknowledged)
                }; return
            }
        }
        if (endToken != null) return
        when (type) {
            "cancel" -> {
                val id = m.string("id"); require(Wire.validHex(id, 32))
                if (sending?.source?.file?.id == id || receiving?.dest?.file?.id == id) {
                    clearActive(); deadline = null; event(TransferEvent.Cancelled)
                }
                emit(message("cancel_ack", id)); return
            }
            "cancel_ack" -> { if (drain != null && drain == m.string("id")) { drain = null; deadline = null }; return }
        }
        if (drain != null) return
        when (type) {
            "manifest" -> {
                require(role == Role.RECEIVER && !active)
                manifest = Wire.parseManifest(m); event(TransferEvent.Manifest(manifest))
            }
            "queue" -> Unit
            "request" -> begin(m)
            "ready", "ack", "complete" -> {
                val s = sending ?: return
                require(m.string("id") == s.source.file.id)
                val offset = m.number("offset")
                when (type) {
                    "ready" -> { require(s.phase == Phase.READY && offset == s.acked); s.phase = Phase.STREAMING; touch(); pump() }
                    "ack" -> {
                        val next = s.acked + minOf(s.chunk.toLong(), s.source.file.size - s.acked)
                        require(s.phase == Phase.STREAMING && offset == next && next > s.acked && next <= s.sent) { "Invalid acknowledged offset." }
                        s.acked = next; touch(); event(TransferEvent.Progress(s.source.file, next)); pump()
                    }
                    else -> {
                        require(s.phase == Phase.COMPLETE && offset == s.source.file.size)
                        s.close(); sending = null; deadline = null; event(TransferEvent.Completed(s.source.file, null))
                    }
                }
            }
            "pause", "resume" -> { require(role == Role.RECEIVER); paused = type == "pause"; touch(); event(TransferEvent.Paused(paused)) }
            "preparing", "metadata", "eof" -> {
                val r = receiving ?: error("Unsolicited transfer message.")
                val d = r.dest; require(m.string("id") == d.file.id)
                when (type) {
                    "preparing" -> {
                        val p = m.getAsJsonObject("checksumProgress")
                        val checked = p.number("checkedBytes"); val elapsed = p.number("elapsedMs"); val complete = p.bool("complete")
                        require(p.number("totalBytes") == d.file.size && checked in 0..d.file.size && elapsed >= 0 &&
                            (!complete || checked == d.file.size) && !r.reportedComplete && checked >= r.checked && elapsed >= r.elapsed)
                        r.checked = checked; r.elapsed = elapsed; r.reportedComplete = complete; touch()
                    }
                    "metadata" -> {
                        val chunk = m.number("chunkSize")
                        require(r.chunk == 0 && m.string("name") == d.file.name && m.number("size") == d.file.size && m.number("offset") == d.offset &&
                            m.string("prefixHash") == d.checkpointHash && m.string("algorithm") == Wire.ALGORITHM && Wire.CHUNKS.any { it.toLong() == chunk }) { "Invalid transfer metadata." }
                        r.chunk = chunk.toInt(); touch(); emit(message("ready", d.file.id, d.offset))
                    }
                    else -> {
                        require(r.chunk != 0 && d.offset == d.file.size && r.used == 0 && m.string("checksum") == d.checkpointHash) { "File integrity check failed. Partial file was not published." }
                        val saved = d.publish(); receiving = null; deadline = null; paused = false
                        // File is already verified and published, even if the final ACK cannot be delivered.
                        event(TransferEvent.Completed(d.file, saved))
                        emit(message("complete", d.file.id, d.file.size))
                    }
                }
            }
            else -> error("Unknown transfer message.")
        }
    }
}
