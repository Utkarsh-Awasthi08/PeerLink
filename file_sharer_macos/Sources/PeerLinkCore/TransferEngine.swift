import Foundation

public enum TransferRole: String, Codable { case sender, receiver }

public enum TransferEvent {
    case manifest([SharedFile])
    case started(SharedFile)
    case progress(SharedFile, Int)
    case completed(SharedFile, URL?)
    case cancelled
    case paused(Bool)
    case failed(String, recoverable: Bool)
    case peerEnded(String)
    case endAcknowledged
}

/// Transport-independent, serial-executor state machine. The host must call all
/// methods on ONE serial queue. File IO and SHA-256 stay off the main/UI thread.
/// A reliable ordered data channel carries JSON text and unframed binary chunks.
public final class TransferEngine {
    private enum Phase { case prefix, ready, streaming, complete }
    private final class Sending {
        let source: SourceFile
        let handle: FileHandle
        let startOffset: Int
        let requestedHash: String
        let chunk: Int
        let window: Int
        let started: TimeInterval
        var phase: Phase = .prefix
        var prefixOffset = 0
        var hash = Wire.zero
        var sent: Int
        var acked: Int
        var block = Data()
        var blockOffset = 0
        var checked = 0
        var lastReport = 0.0
        init(source: SourceFile, handle: FileHandle, offset: Int, hash: String, chunk: Int, window: Int, now: TimeInterval) {
            self.source = source; self.handle = handle; self.startOffset = offset; self.requestedHash = hash
            self.sent = offset; self.acked = offset; self.chunk = chunk; self.window = window; self.started = now
        }
        deinit { try? handle.close() }
    }
    private final class Receiving {
        let destination: ReceiveDestination
        var chunk: Int?
        var block = Data()
        var reported: ChecksumProgress?
        init(_ destination: ReceiveDestination) { self.destination = destination }
    }

    public let role: TransferRole
    private let send: (Frame) throws -> Void
    private let event: (TransferEvent) -> Void
    private let now: () -> TimeInterval
    private let timeout: TimeInterval
    private let sendChunk: Int
    private var sources: [SourceFile]
    public private(set) var manifest: [SharedFile] = []
    private var sending: Sending?
    private var receiving: Receiving?
    private var drainID: String?
    private var paused = false
    private var deadline: TimeInterval?
    private var endToken: String?
    private var endDeadline: TimeInterval?
    private var closed = false
    public var active: Bool { sending != nil || receiving != nil || drainID != nil }
    public var outstandingBytes: Int { sending.map { $0.sent - $0.acked } ?? 0 }

    public init(role: TransferRole, sources: [SourceFile], sendChunk: Int = 65_536,
                timeout: TimeInterval = 30, now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
                send: @escaping (Frame) throws -> Void, event: @escaping (TransferEvent) -> Void) throws {
        self.role = role; self.sources = sources; self.send = send; self.event = event
        self.timeout = timeout; self.now = now; self.sendChunk = sendChunk
        if role == .sender {
            manifest = try Wire.validate(sources.map(\.file))
        }
    }

    public func addSources(_ additions: [SourceFile]) throws {
        guard role == .sender, !closed, !active else { throw PeerLinkError.invalid("Wait until the current transfer finishes.") }
        let combined = sources + additions
        let files = try Wire.validate(combined.map(\.file))
        sources = combined; manifest = files
        try announce()
    }
    public func setPaused(_ value: Bool) throws {
        guard role == .sender, sending != nil, !closed, paused != value else { return }
        paused = value; touch()
        try emit(Control(value ? "pause" : "resume", id: sending?.source.file.id))
        event(.paused(value))
        if !value { try pump() }
    }

    public func announce() throws {
        guard role == .sender, !closed else { return }
        var m = Control("manifest"); m.files = manifest; try emit(m)
    }

    public func request(_ destination: ReceiveDestination) throws {
        guard role == .receiver, !closed, !active, manifest.contains(destination.file) else {
            throw PeerLinkError.invalid("No matching file, or another transfer is active.")
        }
        try destination.rewindToCheckpoint()
        receiving = Receiving(destination); paused = false
        let file = destination.file
        var m = Control("request", id: file.id, offset: destination.checkpointOffset)
        m.index = file.index; m.hash = destination.checkpointHash; m.windowChunks = Wire.window
        touch()
        do { try emit(m); event(.started(file)); event(.progress(file, destination.offset)) }
        catch { receiving = nil; deadline = nil; throw error }
    }

    /// Called by the host's timer and after opening/receiving control frames.
    /// Each prefix tick reads at most one checksum block, so cancellation can run
    /// between blocks even when a very large file is resuming.
    public func tick() {
        guard !closed else { return }
        if let endDeadline, now() >= endDeadline {
            self.endDeadline = nil; endToken = nil; event(.endAcknowledged); return
        }
        if let deadline, now() >= deadline {
            fail(PeerLinkError.connection("Transfer timed out. Retry the connection to resume."), recoverable: drainID == nil)
            return
        }
        guard !paused, sending != nil else { return }
        do { try pump() } catch { fail(error, recoverable: false) }
    }

    public func input(_ frame: Frame) {
        guard !closed else { return }
        do {
            switch frame {
            case .binary(let bytes): try receiveBytes(bytes)
            case .control(let data): try control(Control.decode(data))
            }
        } catch { fail(error, recoverable: false) }
    }

    public func cancel() {
        guard !closed, drainID == nil, let id = sending?.source.file.id ?? receiving?.destination.file.id else { return }
        sending = nil; receiving?.destination.discard(); receiving = nil; paused = false
        drainID = id; touch()
        do { try emit(Control("cancel", id: id)); event(.cancelled) }
        catch { fail(error, recoverable: false) }
    }

    public func endSession(reason: String) {
        guard !closed, endToken == nil, ["disconnect", "kick"].contains(reason) else { return }
        // Stop sending immediately, then send the ordered session-end barrier.
        sending = nil; receiving?.destination.discard(); receiving = nil; deadline = nil
        let token = UUID().uuidString.lowercased()
        endToken = token; endDeadline = now() + 1.5
        var m = Control("session_end"); m.token = token; m.reason = reason
        do { try emit(m) } catch { endToken = nil; endDeadline = nil; event(.endAcknowledged) }
    }

    /// On an accidental disconnect only, preserve the last fully written and
    /// hashed block. The same room/manifest can request the remainder.
    public func detach(preserve: Bool) -> ReceiveDestination? {
        closed = true; sending = nil; drainID = nil; deadline = nil; endDeadline = nil
        let destination = receiving?.destination
        receiving = nil
        if preserve, let destination {
            do { try destination.rewindToCheckpoint(); return destination }
            catch { destination.discard(); return nil }
        }
        destination?.discard()
        return nil
    }

    private func touch() { deadline = paused ? nil : now() + timeout }
    private func emit(_ message: Control) throws { try send(.control(try message.encode())) }
    private func require(_ condition: Bool, _ message: String) throws {
        if !condition { throw PeerLinkError.invalid(message) }
    }
    private func fail(_ error: Error, recoverable: Bool) {
        // Let the host detach and optionally retain a verified checkpoint.
        if !recoverable { _ = detach(preserve: false) }
        else { deadline = nil; paused = true }
        event(.failed(error.localizedDescription, recoverable: recoverable))
    }
    private func report(_ state: Sending, complete: Bool) throws {
        var m = Control("preparing", id: state.source.file.id)
        m.checksumProgress = ChecksumProgress(checkedBytes: state.checked, totalBytes: state.source.file.size,
                                             elapsedMs: max(0, Int((now() - state.started) * 1000)), complete: complete)
        try emit(m); state.lastReport = now()
    }

    private func begin(_ m: Control) throws {
        try require(role == .sender && !active, "Unexpected file request.")
        guard let source = sources.first(where: { $0.file.id == m.id && $0.file.index == m.index }),
              let offset = m.offset, let hash = m.hash, let window = m.windowChunks,
              Wire.validCheckpoint(offset, size: source.file.size, hash: hash), (1...Wire.window).contains(window),
              Wire.chunkSizes.contains(sendChunk) else { throw PeerLinkError.invalid("Invalid request or unsupported message size.") }
        let attrs = try source.url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
        try require(attrs.isRegularFile == true && attrs.fileSize == source.file.size, "Source file changed. Share it again.")
        let handle = try FileHandle(forReadingFrom: source.url)
        let state = Sending(source: source, handle: handle, offset: offset, hash: hash, chunk: sendChunk, window: window, now: now())
        sending = state; paused = false; touch(); event(.started(source.file)); event(.progress(source.file, offset))
        try report(state, complete: false)
        try pump()
    }

    private func readBlock(_ state: Sending, length: Int) throws -> Data {
        guard let data = try state.handle.read(upToCount: length), data.count == length else {
            throw PeerLinkError.storage("Source file changed or could not be read.")
        }
        state.hash = try Wire.chain(state.hash, data)
        state.checked += length
        return data
    }

    private func pump() throws {
        guard let s = sending, !paused else { return }
        let file = s.source.file
        if s.phase == .prefix {
            if s.prefixOffset < s.startOffset {
                let length = min(Wire.checksumBlock, s.startOffset - s.prefixOffset)
                _ = try readBlock(s, length: length); s.prefixOffset += length
                if now() - s.lastReport >= 0.5 && s.prefixOffset < file.size { try report(s, complete: false) }
                touch()
                if s.prefixOffset < s.startOffset { return }
            }
            try require(s.hash == s.requestedHash, "Resume checksum does not match the source.")
            if s.startOffset == file.size { try report(s, complete: true) }
            s.phase = .ready; touch()
            var m = Control("metadata", id: file.id, offset: s.startOffset)
            m.name = file.name; m.size = file.size; m.algorithm = Wire.algorithm; m.prefixHash = s.hash; m.chunkSize = s.chunk
            try emit(m); return
        }
        guard s.phase == .streaming else { return }
        // Native API has a bounded queue because at most window*chunk bytes
        // have been sent without the receiver acknowledging its disk writes.
        while s.sent < file.size {
            let frameLength = min(s.chunk, file.size - s.sent)
            if s.sent - s.acked + frameLength > s.window * s.chunk { break }
            if s.blockOffset == s.block.count {
                s.block = try readBlock(s, length: min(Wire.checksumBlock, file.size - s.sent))
                s.blockOffset = 0
                if s.sent == s.startOffset || s.checked == file.size || now() - s.lastReport >= 0.5 {
                    try report(s, complete: s.checked == file.size)
                }
            }
            let frame = s.block.subdata(in: s.blockOffset..<(s.blockOffset + frameLength))
            s.blockOffset += frameLength; s.sent += frameLength
            try send(.binary(frame))
            if s.blockOffset == s.block.count { s.block = Data(); s.blockOffset = 0 }
        }
        if s.sent == file.size && s.acked == file.size {
            let values = try s.source.url.resourceValues(forKeys: [.fileSizeKey])
            try require(values.fileSize == file.size, "Source file changed during the transfer.")
            s.phase = .complete; touch()
            var m = Control("eof", id: file.id); m.checksum = s.hash; try emit(m)
        }
    }

    private func receiveBytes(_ data: Data) throws {
        if drainID != nil { return } // ordered cancellation barrier
        guard let r = receiving, let chunk = r.chunk else { throw PeerLinkError.invalid("Unexpected binary frame.") }
        let d = r.destination
        let expected = min(chunk, d.file.size - d.offset)
        try require(expected > 0 && data.count == expected, "Invalid chunk length.")
        try d.write(data)
        r.block.append(data)
        if r.block.count == Wire.checksumBlock || d.offset == d.file.size {
            let hash = try Wire.chain(d.checkpointHash, r.block)
            try d.checkpoint(hash: hash)
            r.block = Data()
        }
        touch()
        // Credit is returned only after this write (and any checkpoint) succeeds.
        try emit(Control("ack", id: d.file.id, offset: d.offset))
        event(.progress(d.file, d.offset))
    }

    private func control(_ m: Control) throws {
        if m.type == "session_end" {
            guard let token = m.token, UUID(uuidString: token) != nil, let reason = m.reason,
                  ["disconnect", "kick"].contains(reason) else { throw PeerLinkError.invalid("Invalid session end.") }
            var ack = Control("session_end_ack"); ack.token = token
            try emit(ack); _ = detach(preserve: false); event(.peerEnded(reason)); return
        }
        if m.type == "session_end_ack" {
            if let token = endToken, token == m.token {
                endToken = nil; endDeadline = nil; event(.endAcknowledged)
            }
            return
        }
        if endToken != nil { return }
        if m.type == "cancel" {
            guard let id = m.id, Wire.validHex(id, length: 32) else { throw PeerLinkError.invalid("Invalid cancellation.") }
            if sending?.source.file.id == id || receiving?.destination.file.id == id {
                sending = nil; receiving?.destination.discard(); receiving = nil; deadline = nil; paused = false
                event(.cancelled)
            }
            try emit(Control("cancel_ack", id: id)); return
        }
        if m.type == "cancel_ack" {
            if drainID == m.id && drainID != nil { drainID = nil; deadline = nil }
            return
        }
        if drainID != nil { return }
        switch m.type {
        case "manifest":
            try require(role == .receiver && !active, "Unexpected file manifest.")
            guard let files = m.files else { throw PeerLinkError.invalid("Missing file manifest.") }
            manifest = try Wire.validate(files); event(.manifest(manifest))
        case "queue": return // browser may inform sender an item is queued; only Get starts it
        case "request": try begin(m)
        case "ack", "ready", "complete":
            guard let s = sending else { return } // late ACK after cancelled transfer
            try require(m.id == s.source.file.id, "Acknowledgement for a different file.")
            if m.type == "ready" {
                try require(s.phase == .ready && m.offset == s.acked, "Invalid ready acknowledgement.")
                s.phase = .streaming; touch(); try pump()
            } else if m.type == "ack" {
                let next = s.acked + min(s.chunk, s.source.file.size - s.acked)
                try require(s.phase == .streaming && m.offset == next && next > s.acked && next <= s.sent, "Invalid acknowledged offset.")
                s.acked = next; touch(); event(.progress(s.source.file, next)); try pump()
            } else {
                try require(s.phase == .complete && m.offset == s.source.file.size, "Invalid completion acknowledgement.")
                sending = nil; deadline = nil; event(.completed(s.source.file, nil))
            }
        case "pause", "resume":
            try require(role == .receiver, "Unexpected pause.")
            paused = m.type == "pause"; touch(); event(.paused(paused))
        case "preparing", "metadata", "eof":
            guard let r = receiving, m.id == r.destination.file.id else { throw PeerLinkError.invalid("Unsolicited transfer message.") }
            let d = r.destination
            if m.type == "preparing" {
                guard let p = m.checksumProgress, p.totalBytes == d.file.size,
                      (0...d.file.size).contains(p.checkedBytes), p.elapsedMs >= 0,
                      !p.complete || p.checkedBytes == d.file.size,
                      r.reported.map({ !$0.complete && p.checkedBytes >= $0.checkedBytes && p.elapsedMs >= $0.elapsedMs }) ?? true else {
                    throw PeerLinkError.invalid("Invalid checksum progress.")
                }
                r.reported = p; touch()
            } else if m.type == "metadata" {
                guard r.chunk == nil, m.name == d.file.name, m.size == d.file.size, m.offset == d.offset,
                      m.prefixHash == d.checkpointHash, m.algorithm == Wire.algorithm,
                      let chunk = m.chunkSize, Wire.chunkSizes.contains(chunk) else { throw PeerLinkError.invalid("Invalid transfer metadata.") }
                r.chunk = chunk; touch(); try emit(Control("ready", id: d.file.id, offset: d.offset))
            } else {
                try require(r.chunk != nil && d.offset == d.file.size && r.block.isEmpty &&
                            m.checksum == d.checkpointHash, "File integrity check failed. The partial file was not saved.")
                try d.publish()
                receiving = nil; deadline = nil; paused = false
                try emit(Control("complete", id: d.file.id, offset: d.file.size))
                event(.completed(d.file, d.finalURL))
            }
        default: throw PeerLinkError.invalid("Unknown transfer message.")
        }
    }
}
