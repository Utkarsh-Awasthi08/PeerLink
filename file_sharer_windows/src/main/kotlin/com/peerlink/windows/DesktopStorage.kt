package com.peerlink.windows

import com.peerlink.core.*
import java.io.RandomAccessFile
import java.nio.file.*
import java.nio.file.attribute.BasicFileAttributes

/** Flatten folders using the existing v6 manifest (no symlinks or directory traversal). */
fun selectFolder(path: Path, limit: Int = 2000): List<Path> {
    require(Files.isDirectory(path, LinkOption.NOFOLLOW_LINKS)) { "Choose a regular folder." }
    val result = ArrayList<Path>()
    Files.walk(path).use { stream ->
        val it = stream.iterator()
        while (it.hasNext()) {
            val entry = it.next()
            if (Files.isRegularFile(entry, LinkOption.NOFOLLOW_LINKS)) {
                require(result.size < limit) { "Folder contains more than $limit files." }
                result.add(entry.toAbsolutePath().normalize())
            }
        }
    }
    return result.sortedBy { it.toString() }
}

class DesktopSource(val path: Path, index: Long): Source {
    private fun attrs() = Files.readAttributes(path, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS).also {
        require(it.isRegularFile && it.size() in 0..Wire.SAFE_INTEGER) { "Choose a regular file." }
    }
    private val original = attrs()
    override val file = SharedFile(Wire.id(), index, Wire.safeName(path.fileName.toString()), original.size())
    override fun checkUnchanged() {
        val current = attrs()
        require(current.size() == original.size() && current.lastModifiedTime() == original.lastModifiedTime() &&
            current.fileKey() == original.fileKey()) { "Source changed. Choose the file again." }
    }
    override fun open() = Files.newInputStream(path, StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)
}

/** Part files are private until verified, and existing destination files are never overwritten. */
class DesktopDestination(override val file: SharedFile, private val target: Path): Destination {
    private val temp: Path
    private var storage: RandomAccessFile? = null
    private var published = false
    override var offset = 0L
        private set
    override var checkpointOffset = 0L
        private set
    override var checkpointHash = Wire.ZERO
        private set
    init {
        require(!Files.exists(target, LinkOption.NOFOLLOW_LINKS)) { "Destination already exists. Choose a different name." }
        val parent = target.toAbsolutePath().parent ?: error("Choose a destination folder.")
        temp = Files.createTempFile(parent, ".peerlink-", ".part")
        try { storage = RandomAccessFile(temp.toFile(), "rw") } catch (e: Exception) { Files.deleteIfExists(temp); throw e }
    }
    override fun write(bytes: ByteArray) {
        require(offset + bytes.size <= file.size)
        val s = storage ?: error("Destination closed.")
        s.write(bytes); offset += bytes.size
    }
    override fun checkpoint(hash: String) {
        require(Wire.checkpoint(offset, file.size, hash))
        storage?.fd?.sync() ?: error("Destination closed.")
        checkpointOffset = offset; checkpointHash = hash
    }
    override fun rewind() {
        val s = storage ?: error("Destination closed.")
        s.setLength(checkpointOffset); s.seek(checkpointOffset); offset = checkpointOffset
    }
    override fun publish(): String {
        val s = storage ?: error("Destination closed.")
        check(offset == file.size && checkpointOffset == file.size && s.length() == file.size)
        s.fd.sync(); s.close(); storage = null
        Files.move(temp, target.toAbsolutePath()) // no REPLACE_EXISTING
        published = true
        return target.toAbsolutePath().toString()
    }
    override fun discard() {
        runCatching { storage?.close() }; storage = null
        if (!published) runCatching { Files.deleteIfExists(temp) }
    }
}
