package com.peerlink.core

import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.security.MessageDigest

class TransferTest {
    private class TestSource(val bytes: ByteArray) : Source {
        override val file = SharedFile("a".repeat(32), 0, "example.bin", bytes.size.toLong())
        var reads = 0
        var closed = false
        override fun open(): InputStream = object : ByteArrayInputStream(bytes) {
            override fun read(b: ByteArray, off: Int, len: Int): Int { reads++; return super.read(b, off, len) }
            override fun close() { closed = true; super.close() }
        }
        override fun checkUnchanged() = Unit
    }
    private class Sink(override val file: SharedFile) : Destination {
        val bytes = ByteArray(file.size.toInt())
        override var offset = 0L
        override var checkpointOffset = 0L
        override var checkpointHash = Wire.ZERO
        var published = false; var discarded = false; var failWrite = false
        override fun write(bytes: ByteArray) {
            if (failWrite) error("Disk full")
            bytes.copyInto(this.bytes, offset.toInt()); offset += bytes.size
        }
        override fun checkpoint(hash: String) { checkpointOffset = offset; checkpointHash = hash }
        override fun rewind() { offset = checkpointOffset }
        override fun publish(): String { published = true; return "test://verified" }
        override fun discard() { discarded = true }
    }
    private class Pairing(val src: TestSource, val sink: Sink = Sink(src.file), val chunk: Int = Wire.CHUNK) {
        val toReceiver = ArrayDeque<Frame>(); val toSender = ArrayDeque<Frame>()
        val senderEvents = mutableListOf<TransferEvent>(); val receiverEvents = mutableListOf<TransferEvent>()
        var clock = 0L; var peak = 0L; var transmitted = 0L
        val sender = TransferEngine(Role.SENDER, listOf(src), chunk, now = { clock }, send = {
            if (it is Frame.Binary) transmitted += it.bytes.size
            toReceiver.add(it)
        }, event = senderEvents::add)
        val receiver = TransferEngine(Role.RECEIVER, now = { clock }, send = toSender::add, event = receiverEvents::add)
        init { sender.announce(); receiver.input(toReceiver.removeFirst()); receiver.request(sink) }
        fun step() {
            if (toSender.isNotEmpty()) sender.input(toSender.removeFirst())
            peak = maxOf(peak, sender.outstanding)
            if (toReceiver.isNotEmpty()) receiver.input(toReceiver.removeFirst())
            sender.tick(); receiver.tick()
        }
        fun until(condition: () -> Boolean) {
            repeat(10000) { if (condition()) return; step() }; error("Pair did not finish.")
        }
        fun done() = until { senderEvents.any { it is TransferEvent.Completed } || receiverEvents.any { it is TransferEvent.Failed } || senderEvents.any { it is TransferEvent.Failed } }
    }
    private fun source(n: Int) = TestSource(ByteArray(n) { (it % 251).toByte() })
    @Test fun checksumMatchesIndependentDigest() {
        val bytes = byteArrayOf(1, 2, 3)
        val hash = MessageDigest.getInstance("SHA-256").digest(ByteArray(32) + bytes)
        assertEquals(Wire.hex(hash), Wire.chain(Wire.ZERO, bytes))
    }
    @Test fun secureCodesAndDirectionalChunkSizes() {
        val codes = (1..200).map { Wire.code() }
        assertTrue(codes.all(Wire::validCode)); assertEquals(codes.size, codes.toSet().size)
        assertEquals(65536, Wire.selectChunk(null)); assertEquals(Wire.CHUNK, Wire.selectChunk("a=max-message-size:262144\r\n"))
        assertEquals(0, Wire.selectChunk("a=max-message-size:1000"))
    }
    @Test fun rejectsMaliciousManifest() {
        val file = source(1).file
        for (name in listOf("../secret", "a/b", "a\\b", "CON.txt", "file.", "file\u0000")) {
            assertThrows(IllegalArgumentException::class.java) { Wire.validate(listOf(file.copy(name = name))) }
        }
        assertThrows(IllegalArgumentException::class.java) { Wire.validate(listOf(file, file.copy(index = 2))) }
        assertThrows(IllegalArgumentException::class.java) { Wire.validate(listOf(file.copy(size = -1))) }
        assertThrows(IllegalArgumentException::class.java) { Wire.validate(listOf(file, file.copy(index = 1, id = "b".repeat(32), name = "EXAMPLE.bin"))) }
    }
    @Test fun transfersAndVerifiesAtEverySupportedChunkSize() {
        for (chunk in Wire.CHUNKS) {
            val p = Pairing(source(chunk * 17 + 7), chunk = chunk); p.done()
            assertArrayEquals(p.src.bytes, p.sink.bytes)
            assertTrue(p.sink.published); assertTrue(p.src.closed)
            assertTrue(p.senderEvents.any { it is TransferEvent.Completed })
            assertTrue(p.peak <= chunk.toLong() * Wire.WINDOW)
        }
    }
    @Test fun emptyFile() {
        val p = Pairing(source(0)); p.done()
        assertTrue(p.sink.published); assertEquals(0L, p.transmitted); assertEquals(Wire.ZERO, p.sink.checkpointHash)
    }
    @Test fun senderWaitsForReceiverCreditsAndReadsOnlyBoundedBlocks() {
        val p = Pairing(source(Wire.BLOCK * 2 + 17))
        p.until { p.sender.outstanding == Wire.BLOCK.toLong() }
        assertEquals(Wire.BLOCK.toLong(), p.transmitted)
        val sent = p.transmitted; repeat(20) { p.sender.tick() }
        assertEquals(sent, p.transmitted) // no receiver credit returned
        assertEquals(1, p.src.reads)
        p.done()
        assertTrue(p.sink.published); assertEquals(3, p.src.reads)
        assertEquals(Wire.BLOCK.toLong(), p.peak)
    }
    @Test fun corruptionNeverPublishes() {
        val p = Pairing(source(Wire.CHUNK + 7))
        while (p.toReceiver.none { it is Frame.Binary }) p.step()
        val frames = p.toReceiver.toList(); p.toReceiver.clear()
        frames.forEach { p.toReceiver.add(if (it is Frame.Binary) Frame.Binary(it.bytes.copyOf().apply { this[0] = (this[0].toInt() xor 1).toByte() }) else it) }
        p.done(); assertFalse(p.sink.published); assertTrue(p.sink.discarded)
    }
    @Test fun storageFailureReturnsNoCreditForFailedWrite() {
        val p = Pairing(source(Wire.CHUNK + 7)); p.sink.failWrite = true; p.done()
        assertTrue(p.sink.discarded); assertFalse(p.sink.published)
        assertEquals(0L, p.sink.offset)
        assertTrue(p.receiverEvents.any { it is TransferEvent.Failed })
    }
    @Test fun resumeKeepsVerifiedBlockAndResendsOnlyRemainder() {
        val p = Pairing(source(Wire.BLOCK + Wire.CHUNK * 4 + 7))
        p.until { p.sink.offset > Wire.BLOCK }
        val d = p.receiver.detach(true) as Sink
        p.sender.detach(false)
        assertEquals(Wire.BLOCK.toLong(), d.offset); assertFalse(d.discarded)
        val resumed = Pairing(p.src, d); resumed.done()
        assertEquals(p.src.file.size - Wire.BLOCK, resumed.transmitted)
        assertArrayEquals(p.src.bytes, d.bytes); assertTrue(d.published)
    }
    @Test fun wrongResumePrefixFailsBeforeSendingData() {
        val src = source(Wire.BLOCK + 1); val d = Sink(src.file)
        d.checkpointOffset = Wire.BLOCK.toLong(); d.checkpointHash = "f".repeat(64)
        val p = Pairing(src, d); p.done()
        assertEquals(0L, p.transmitted); assertTrue(p.senderEvents.any { it is TransferEvent.Failed })
    }
    @Test fun cancellationDrainsQueuedFramesAndPermitsAnotherRequest() {
        val p = Pairing(source(Wire.BLOCK + 7))
        p.until { p.sender.outstanding > 0L }
        p.receiver.cancel()
        p.until { !p.receiver.active && !p.sender.active }
        assertTrue(p.sink.discarded); assertFalse(p.sink.published)
        val second = Sink(p.src.file); p.receiver.request(second)
        p.until { second.published }; assertArrayEquals(p.src.bytes, second.bytes)
    }
    @Test fun deliberateDisconnectIsNotRecoverable() {
        val p = Pairing(source(Wire.BLOCK + 7)); p.until { p.sender.outstanding > 0L }
        p.sender.endSession("kick")
        p.until { p.receiverEvents.any { it is TransferEvent.PeerEnded } }
        assertTrue(p.sink.discarded)
        assertEquals("kick", (p.receiverEvents.last { it is TransferEvent.PeerEnded } as TransferEvent.PeerEnded).reason)
    }
    @Test fun timeoutIsRecoverableAndClosesSourceOnDetach() {
        val p = Pairing(source(Wire.BLOCK + 7)); p.until { p.sender.outstanding > 0L }
        p.clock += 31_000; p.sender.tick()
        assertTrue(p.senderEvents.filterIsInstance<TransferEvent.Failed>().last().recoverable)
        p.sender.detach(false); assertTrue(p.src.closed)
    }
    @Test fun rejectsInvalidVersionAndNumericTypes() {
        assertThrows(IllegalArgumentException::class.java) { Wire.decode("""{"v":5,"type":"manifest"}""".toByteArray()) }
        assertThrows(IllegalArgumentException::class.java) { Wire.decode("""{"v":"6","type":"manifest"}""".toByteArray()) }
        assertThrows(IllegalArgumentException::class.java) { Wire.decode(ByteArray(65_537)) }
    }
    @Test fun rejectsExcessiveJsonNesting() {
        val deep = """{"v":6,"type":"manifest","files":""" + "[".repeat(100) + "0" + "]".repeat(100) + "}"
        assertThrows(IllegalArgumentException::class.java) { Wire.decode(deep.toByteArray()) }
        assertEquals("{{{{[[[[", Wire.decode("""{"v":6,"type":"{{{{[[[["}""".toByteArray()).string("type"))
    }
    @Test fun pauseStopsSendingUntilResume() {
        val p = Pairing(source(Wire.BLOCK * 2 + 7))
        p.until { p.sender.outstanding > 0L }
        p.sender.setPaused(true)
        p.until { p.receiverEvents.any { it is TransferEvent.Paused && it.paused } }
        repeat(100) { p.step() }
        val sent = p.transmitted
        repeat(100) { p.step() }
        assertEquals(sent, p.transmitted)
        p.sender.setPaused(false); p.done()
        assertTrue(p.sink.published)
    }
    @Test fun addedFilesAreAnnouncedWithoutChangingExistingIdentity() {
        val p = Pairing(source(7)); p.done()
        val second = object : Source {
            override val file = SharedFile("c".repeat(32), 1, "second.bin", 1)
            override fun open() = ByteArrayInputStream(byteArrayOf(9))
            override fun checkUnchanged() = Unit
        }
        p.sender.addSources(listOf(second))
        p.until { p.receiver.manifest.size == 2 }
        assertEquals(p.src.file, p.receiver.manifest.first())
        assertEquals(second.file, p.receiver.manifest.last())
    }
    @Test fun prematureEofCannotPublish() {
        val p = Pairing(source(Wire.CHUNK + 7))
        p.until { p.sender.outstanding > 0 }
        p.receiver.input(Wire.encode(message("eof", p.src.file.id).apply { addProperty("checksum", Wire.ZERO) }))
        assertFalse(p.sink.published); assertTrue(p.sink.discarded)
    }
    @Test fun forgedAcknowledgementIsRejected() {
        val p = Pairing(source(Wire.BLOCK + 7))
        p.until { p.sender.outstanding > 0 }
        p.sender.input(Wire.encode(message("ack", p.src.file.id, p.src.file.size)))
        assertTrue(p.senderEvents.any { it is TransferEvent.Failed })
        assertTrue(p.src.closed)
    }
    @Test fun cancellationTimeoutDoesNotRetainPartialFile() {
        val p = Pairing(source(Wire.BLOCK + 7))
        p.until { p.sender.outstanding > 0 }; p.receiver.cancel()
        p.clock += 31_000; p.receiver.tick()
        assertTrue(p.receiverEvents.filterIsInstance<TransferEvent.Failed>().last().recoverable.not())
        assertTrue(p.sink.discarded)
    }
    @Test fun rateUsesRecentPayloadBytesAndSmoothedEta() {
        val rate = TransferRate()
        assertEquals(0.0, rate.sample(0, 10_000_000, 20_000_000)!!.speed, 0.001)
        val sample = rate.sample(1000, 12_000_000, 20_000_000)!!
        assertEquals(2_000_000.0, sample.speed, 0.001); assertEquals(4.0, sample.eta!!, 0.001)
        rate.reset(); assertEquals(0.0, rate.sample(2000, 15_000_000, 20_000_000)!!.speed, 0.001)
    }
}
