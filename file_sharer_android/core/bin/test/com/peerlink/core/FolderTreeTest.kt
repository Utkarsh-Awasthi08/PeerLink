package com.peerlink.core

import org.junit.Assert.*
import org.junit.Test

class FolderTreeTest {
    @Test fun nestedFilesCyclesAndDuplicates() {
        val tree = mapOf(
            "root" to listOf(FolderChild("a", false), FolderChild("sub", true)),
            "sub" to listOf(FolderChild("b", false), FolderChild("a", false), FolderChild("root", true))
        )
        assertEquals(listOf("a", "b"), collectFolderFiles("root", { tree.getValue(it).asSequence() }))
    }
    @Test fun respectsFileAndDirectoryLimits() {
        assertThrows(IllegalArgumentException::class.java) {
            collectFolderFiles("root", { sequenceOf(FolderChild("a", false), FolderChild("b", false)) }, fileLimit = 1)
        }
        assertThrows(IllegalArgumentException::class.java) {
            collectFolderFiles("root", { sequenceOf(FolderChild(it + "/sub", true)) }, directoryLimit = 3)
        }
        assertTrue(collectFolderFiles("empty", { emptySequence() }).isEmpty())
    }
}
