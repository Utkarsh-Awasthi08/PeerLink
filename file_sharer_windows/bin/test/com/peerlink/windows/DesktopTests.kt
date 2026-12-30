package com.peerlink.windows

import com.peerlink.core.*
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class DesktopTests {
    @get:Rule val temp = TemporaryFolder()
    @Test fun nestedFoldersAndLimits() {
        val root = temp.newFolder("tree").toPath()
        val nested = Files.createDirectory(root.resolve("nested"))
        Files.write(root.resolve("first.txt"), byteArrayOf(1))
        Files.write(nested.resolve("second.txt"), byteArrayOf(2))
        runCatching { Files.createSymbolicLink(root.resolve("shortcut"), nested) }
        assertEquals(listOf("first.txt", "second.txt"), selectFolder(root).map { it.fileName.toString() })
        assertThrows(IllegalArgumentException::class.java) { selectFolder(root, 1) }
        assertTrue(selectFolder(Files.createDirectory(root.resolve("empty"))).isEmpty())
    }
    @Test fun detectsChangedSource() {
        val path = temp.newFile("original").toPath()
        val source = DesktopSource(path, 0)
        Files.write(path, byteArrayOf(1))
        assertThrows(IllegalArgumentException::class.java) { source.checkUnchanged() }
    }
    @Test fun checkpointRewindAndPublication() {
        val folder = temp.newFolder().toPath()
        val target = folder.resolve("received.bin")
        val first = ByteArray(Wire.BLOCK) { 12 }
        val last = byteArrayOf(1, 2, 3)
        val file = SharedFile(Wire.id(), 0, "received.bin", (first.size + last.size).toLong())
        val destination = DesktopDestination(file, target)
        destination.write(first); destination.checkpoint(Wire.chain(Wire.ZERO, first))
        destination.write(byteArrayOf(99)); destination.rewind()
        assertEquals(first.size.toLong(), destination.offset)
        assertFalse(Files.exists(target))
        destination.write(last); destination.checkpoint(Wire.chain(destination.checkpointHash, last))
        destination.publish(); destination.discard()
        assertArrayEquals(first + last, Files.readAllBytes(target))
        assertThrows(IllegalArgumentException::class.java) { DesktopDestination(file, target) }
        assertEquals(1L, Files.list(folder).use { it.count() })
    }
    @Test fun cancellationRemovesPartial() {
        val folder = temp.newFolder().toPath()
        val target = folder.resolve("received.bin")
        val dest = DesktopDestination(SharedFile(Wire.id(), 0, "received.bin", 10), target)
        dest.write(byteArrayOf(1, 2)); dest.discard()
        assertEquals(0L, Files.list(folder).use { it.count() })
    }

    /** Real libwebrtc sockets/data channels; no signaling server or internet required. */
    @Test fun nativeDataChannelTransfersVerifiedFile() {
        val dir = temp.newFolder().toPath()
        val input = dir.resolve("sample.bin")
        val target = dir.resolve("received.bin")
        val bytes = ByteArray(Wire.BLOCK + Wire.CHUNK + 17) { (it % 251).toByte() }
        Files.write(input, bytes)
        val source = DesktopSource(input, 0)
        val queue = ScheduledThreadPoolExecutor(1)
        val done = CountDownLatch(1)
        val error = AtomicReference<Throwable?>()
        var sender: NativePeer? = null
        var receiver: NativePeer? = null
        var sendEngine: TransferEngine? = null
        var receiveEngine: TransferEngine? = null
        var destination: DesktopDestination? = null
        var announced = false
        var completion = 0
        fun fail(t: Throwable) { error.compareAndSet(null, t); done.countDown() }
        fun guard(block: () -> Unit) { try { block() } catch (e: Throwable) { fail(e) } }
        fun ready() {
            if (sendEngine != null && receiveEngine != null && !announced) {
                announced = true; sendEngine!!.announce()
            }
        }
        fun event(event: TransferEvent) {
            when (event) {
                is TransferEvent.Manifest -> {
                    destination = DesktopDestination(event.files.single(), target)
                    receiveEngine!!.request(destination!!)
                }
                is TransferEvent.Completed -> if (++completion == 2) done.countDown()
                is TransferEvent.Failed -> fail(IllegalStateException(event.message))
                else -> Unit
            }
        }
        try {
            queue.execute { guard {
                sender = NativePeer(queue, emptyList(), { receiver!!.candidate(it) },
                    { _, sdp -> receiver!!.answer(sdp) },
                    { chunk -> guard { sendEngine = TransferEngine(Role.SENDER, listOf(source), chunk, send = { sender!!.send(it) }, event = ::event); ready() } },
                    { guard { sendEngine!!.input(it) } }, { fail(IllegalStateException(it)) })
                receiver = NativePeer(queue, emptyList(), { sender!!.candidate(it) },
                    { _, sdp -> sender!!.acceptAnswer(sdp) },
                    { chunk -> guard { receiveEngine = TransferEngine(Role.RECEIVER, emptyList(), chunk, send = { receiver!!.send(it) }, event = ::event); ready() } },
                    { guard { receiveEngine!!.input(it) } }, { fail(IllegalStateException(it)) })
                sender!!.offer()
            } }
            queue.scheduleAtFixedRate({ guard { sendEngine?.tick(); receiveEngine?.tick() } }, 10, 10, TimeUnit.MILLISECONDS)
            assertTrue("Native data channel timed out", done.await(35, TimeUnit.SECONDS))
            error.get()?.let { throw AssertionError("Native test failed", it) }
            assertArrayEquals(bytes, Files.readAllBytes(target))
            assertEquals(2, completion)
        } finally {
            queue.submit { sendEngine?.detach(false); receiveEngine?.detach(false); destination?.discard(); sender?.close(); receiver?.close(); NativePeer.shutdownFactory() }.get(10, TimeUnit.SECONDS)
            queue.shutdownNow()
        }
    }
}
