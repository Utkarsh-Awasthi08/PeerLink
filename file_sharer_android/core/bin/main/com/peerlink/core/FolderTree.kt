package com.peerlink.core

/** Bounded traversal for document providers, whose IDs need not be filesystem paths. */
data class FolderChild(val id: String, val directory: Boolean)

fun collectFolderFiles(
    root: String,
    children: (String) -> Sequence<FolderChild>,
    fileLimit: Int = 2000,
    directoryLimit: Int = 10_000,
): List<String> {
    val pending = ArrayDeque<String>()
    val visited = HashSet<String>()
    val files = LinkedHashSet<String>()
    pending.add(root)
    while (pending.isNotEmpty()) {
        val directory = pending.removeFirst()
        if (!visited.add(directory)) continue
        require(visited.size <= directoryLimit) { "Too many subfolders." }
        for (child in children(directory)) {
            if (child.directory) {
                if (child.id !in visited) {
                    require(pending.size < directoryLimit) { "Too many subfolders." }
                    pending.add(child.id)
                }
            } else if (files.add(child.id)) {
                require(files.size <= fileLimit) { "Choose at most $fileLimit files." }
            }
        }
    }
    return files.toList()
}
