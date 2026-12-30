package com.peerlink.core

import java.io.InputStream

/** Open a fresh sequential stream for each request. Never buffer the full file. */
interface Source {
    val file: SharedFile
    fun open(): InputStream
    fun checkUnchanged()
}
interface Destination {
    val file: SharedFile
    val offset: Long
    val checkpointOffset: Long
    val checkpointHash: String
    fun write(bytes: ByteArray)
    /** Flush data before publishing this verified checkpoint. */
    fun checkpoint(hash: String)
    fun rewind()
    /** Return a platform-specific saved-file reference, after verification. */
    fun publish(): String
    fun discard()
}
