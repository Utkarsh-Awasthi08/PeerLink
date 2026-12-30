import Foundation

public enum FolderSelection {
    public static func files(in folder: URL, limit: Int = 2000) throws -> [URL] {
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .isDirectoryKey, .isSymbolicLinkKey]
        let root = try folder.resourceValues(forKeys: keys)
        guard root.isDirectory == true, root.isSymbolicLink != true else {
            throw CocoaError(.fileReadUnsupportedScheme)
        }
        var pending = [folder]
        var files: [URL] = []
        var directories = 0
        while let directory = pending.popLast() {
            directories += 1
            guard directories <= 10000 else { throw CocoaError(.fileReadTooLarge) }
            for url in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: Array(keys)) {
                let values = try url.resourceValues(forKeys: keys)
                if values.isSymbolicLink == true { continue }
                if values.isDirectory == true {
                    guard pending.count < 10000 else { throw CocoaError(.fileReadTooLarge) }
                    pending.append(url)
                } else if values.isRegularFile == true {
                    guard files.count < limit else { throw CocoaError(.fileReadTooLarge) }
                    files.append(url.standardizedFileURL)
                }
            }
        }
        return files.sorted { $0.path < $1.path }
    }
}
