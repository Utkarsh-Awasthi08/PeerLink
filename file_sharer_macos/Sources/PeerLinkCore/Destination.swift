import Foundation

/// A private sibling temporary file. Nothing is published under the user's chosen
/// filename until both byte count and checksum have been verified.
public final class ReceiveDestination {
    public let file: SharedFile
    public let finalURL: URL
    public let partialURL: URL
    public private(set) var offset = 0
    public private(set) var checkpointOffset = 0
    public private(set) var checkpointHash = Wire.zero
    private var handle: FileHandle?
    private var published = false

    public init(file: SharedFile, finalURL: URL) throws {
        self.file = file
        self.finalURL = finalURL
        self.partialURL = finalURL.deletingLastPathComponent().appendingPathComponent(".peerlink-\(UUID().uuidString).part")
        guard !FileManager.default.fileExists(atPath: finalURL.path) else {
            throw PeerLinkError.storage("Choose a new filename; the destination already exists.")
        }
        guard FileManager.default.createFile(atPath: partialURL.path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
            throw PeerLinkError.storage("Cannot create a temporary file. Check the folder permissions and available disk space.")
        }
        do { handle = try FileHandle(forWritingTo: partialURL) }
        catch { try? FileManager.default.removeItem(at: partialURL); throw error }
    }

    public func write(_ bytes: Data) throws {
        guard let handle, bytes.count <= file.size - offset else { throw PeerLinkError.storage("Invalid destination write.") }
        try handle.write(contentsOf: bytes)
        offset += bytes.count
    }

    public func checkpoint(hash: String) throws {
        guard let handle, Wire.validCheckpoint(offset, size: file.size, hash: hash) else {
            throw PeerLinkError.invalid("Invalid persisted checkpoint.")
        }
        // Flush the checkpoint to disk before advertising it as resumable.
        try handle.synchronize()
        checkpointOffset = offset
        checkpointHash = hash
    }

    /// Roll back an incomplete checksum block; reopen at the verified prefix.
    public func rewindToCheckpoint() throws {
        guard let handle, !published else { throw PeerLinkError.storage("Destination is no longer open.") }
        try handle.truncate(atOffset: UInt64(checkpointOffset))
        try handle.seek(toOffset: UInt64(checkpointOffset))
        offset = checkpointOffset
    }

    public func publish() throws {
        guard let handle, offset == file.size, checkpointOffset == file.size, !published else {
            throw PeerLinkError.storage("Cannot publish an incomplete file.")
        }
        try handle.synchronize()
        try handle.close()
        self.handle = nil
        // moveItem fails if the final path has appeared since the save dialog.
        try FileManager.default.moveItem(at: partialURL, to: finalURL)
        published = true
    }

    public func discard() {
        try? handle?.close()
        handle = nil
        if !published { try? FileManager.default.removeItem(at: partialURL) }
    }
    deinit { discard() }
}
