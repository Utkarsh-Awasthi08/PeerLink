package com.peerlink.android

import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import com.peerlink.core.FolderChild
import com.peerlink.core.collectFolderFiles

/** Read tree children with the user-granted SAF permission; no broad storage permission. */
internal fun folderFiles(resolver: ContentResolver, root: Uri): List<Uri> {
    val ids = collectFolderFiles(DocumentsContract.getTreeDocumentId(root), children = { parent ->
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(root, parent)
        val cursor = resolver.query(children, arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_MIME_TYPE), null, null, null) ?: error("Cannot read folder.")
        // Close each provider cursor even if enumeration fails. The individual
        // listing is bounded before it reaches the traversal.
        cursor.use {
            val entries = ArrayList<FolderChild>()
            while (it.moveToNext()) {
                require(entries.size < 12_000) { "Too many folder entries." }
                entries.add(FolderChild(it.getString(0), it.getString(1) == DocumentsContract.Document.MIME_TYPE_DIR))
            }
            entries.asSequence()
        }
    })
    var uriBytes = 0
    return ids.map { id ->
        val uri = DocumentsContract.buildDocumentUriUsingTree(root, id)
        uriBytes += uri.toString().length * 2
        require(uriBytes <= 256_000) { "Folder selection is too large. Choose fewer files." }
        uri
    }
}
