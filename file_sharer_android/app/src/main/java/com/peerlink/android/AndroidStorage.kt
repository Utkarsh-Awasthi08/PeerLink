package com.peerlink.android

import android.content.ContentResolver
import android.content.ContentValues
import android.net.Uri
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.MediaStore
import android.system.Os
import android.system.OsConstants
import android.webkit.MimeTypeMap
import java.util.Locale
import android.provider.OpenableColumns
import com.peerlink.core.*
import java.io.FileOutputStream
import java.io.InputStream
import java.nio.ByteBuffer

/** Source permission is provided by Android's system document picker. */
class AndroidSource(private val resolver: ContentResolver, val uri: Uri, index: Long) : Source {
    private fun metadata(): Pair<String, Long> {
        require(uri.scheme == "content") { "Choose a file using the system picker." }
        return resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use {
            require(it.moveToFirst() && !it.isNull(0) && !it.isNull(1)) { "This file provider does not report a file size. Download the file locally first." }
            val size = it.getLong(1)
            require(size in 0..Wire.SAFE_INTEGER) { "Unsupported file size." }
            Wire.safeName(it.getString(0)) to size
        } ?: error("The selected file is unavailable.")
    }
    override val file = metadata().let { SharedFile(Wire.id(), index, it.first, it.second) }
    override fun open(): InputStream {
        val fd = resolver.openFileDescriptor(uri, "r") ?: error("Cannot read the selected file.")
        try {
            val info = Os.fstat(fd.fileDescriptor)
            require(OsConstants.S_ISREG(info.st_mode) && info.st_size == file.size) {
                "This provider does not expose a local regular file. Download it locally and choose it again."
            }
            return ParcelFileDescriptor.AutoCloseInputStream(fd)
        } catch (e: Exception) { fd.close(); throw e }
    }
    override fun checkUnchanged() { require(metadata() == (file.name to file.size)) { "Source file changed. Select it again." } }
}

/** Pending MediaStore entry stays unpublished until size and SHA-256 verification. */
class AndroidDestination(private val resolver: ContentResolver, override val file: SharedFile) : Destination {
    private val uri: Uri
    private var descriptor: ParcelFileDescriptor? = null
    private var stream: FileOutputStream? = null
    private var published = false
    private var discarded = false
    override var offset = 0L
        private set
    override var checkpointOffset = 0L
        private set
    override var checkpointHash = Wire.ZERO
        private set

    init {
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, Wire.safeName(file.name))
            val extension = file.name.substringAfterLast('.', "").lowercase(Locale.ROOT)
            put(MediaStore.Downloads.MIME_TYPE, MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension) ?: "application/octet-stream")
            put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/PeerLink")
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: error("Unable to allocate download storage.")
        try {
            descriptor = resolver.openFileDescriptor(uri, "rw") ?: error("Cannot open download storage.")
            stream = ParcelFileDescriptor.AutoCloseOutputStream(descriptor!!)
        } catch (e: Exception) { discard(); throw e }
    }
    override fun write(bytes: ByteArray) {
        check(!published && !discarded)
        require(offset + bytes.size <= file.size)
        val channel = stream?.channel ?: error("Download storage is closed.")
        val data = ByteBuffer.wrap(bytes)
        while (data.hasRemaining()) {
            check(channel.write(data) > 0) { "Disk could not accept data. Check free storage." }
        }
        offset += bytes.size
    }
    override fun checkpoint(hash: String) {
        require(Wire.checkpoint(offset, file.size, hash))
        descriptor?.fileDescriptor?.sync() ?: error("Download storage is closed.")
        checkpointOffset = offset; checkpointHash = hash
    }
    override fun rewind() {
        check(!published && !discarded)
        val ch = stream?.channel ?: error("Download storage is closed.")
        ch.truncate(checkpointOffset); ch.position(checkpointOffset); offset = checkpointOffset
    }
    private fun closeStorage() {
        val output = stream; stream = null
        val fd = descriptor; descriptor = null
        if (output != null) runCatching { output.close() } else runCatching { fd?.close() }
    }
    override fun publish(): String {
        check(!published && !discarded && offset == file.size && checkpointOffset == file.size)
        check(stream?.channel?.size() == file.size) { "Saved file size mismatch." }
        descriptor?.fileDescriptor?.sync() ?: error("Download storage is closed.")
        closeStorage()
        val values = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
        check(resolver.update(uri, values, null, null) == 1) { "Unable to publish the verified file." }
        published = true
        return uri.toString()
    }
    override fun discard() {
        if (published || discarded) return
        discarded = true; closeStorage(); runCatching { resolver.delete(uri, null, null) }
    }
}
