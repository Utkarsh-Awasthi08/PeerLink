import XCTest
@testable import PeerLinkCore
import CryptoKit

final class CoreTests: XCTestCase {
    private func temporary() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: url) }
        return url
    }
    private func sample(_ count: Int) -> Data { Data((0..<count).map { UInt8(truncatingIfNeeded: $0 &* 31) }) }
    func testRoomAndManifestValidation() throws {
        let codes = try Set((0..<200).map { _ in try Wire.code() })
        XCTAssertEqual(codes.count, 200); XCTAssertTrue(codes.allSatisfy(Wire.validCode))
        XCTAssertFalse(Wire.validCode("abcdefghio")); XCTAssertFalse(Wire.validCode("ABCDEF1234"))
        let good = SharedFile(id: try Wire.id(), index: 0, name: "report.pdf", size: 42)
        XCTAssertEqual(try Wire.validate([good]), [good])
        XCTAssertThrowsError(try Wire.validate([good, good]))
        for name in ["../escape", "foo/bar", "file.", "CON.txt", "a\\b", "x\u{0}z"] { XCTAssertThrowsError(try Wire.safeName(name)) }
        XCTAssertThrowsError(try Wire.validate([SharedFile(id: good.id, index: 0, name: "bad", size: -1)]))
    }
    func testChecksumMatchesBrowserReference() throws {
        // Reference calculated from JS protocol.mjs: SHA256(32 zeros + UTF8("abc")).
        XCTAssertEqual(try Wire.chain(Wire.zero, Data("abc".utf8)), "365aa7d8f7f9402c4b9434502b4cc89ddb09fe50d7cd95b493b834c62d5a5370")
        XCTAssertTrue(Wire.validCheckpoint(Wire.checksumBlock, size: Wire.checksumBlock + 1, hash: String(repeating: "a", count: 64)))
        XCTAssertFalse(Wire.validCheckpoint(1, size: 100, hash: Wire.zero))
        XCTAssertEqual(Wire.selectChunk(remoteSDP: "v=0\r\na=max-message-size:262144\r\n"), Wire.chunk)
        XCTAssertEqual(Wire.selectChunk(remoteSDP: nil), 65_536)
        XCTAssertEqual(Wire.selectChunk(remoteSDP: "a=max-message-size:1000"), 0)
        XCTAssertThrowsError(try Control.decode(Data(#"{"v":5,"type":"manifest","files":[]}"#.utf8)))
    }
    private final class Link {
        var toSender: [Frame] = [], toReceiver: [Frame] = []
        var events: [TransferEvent] = []
        var peak = 0
        var sender: TransferEngine!, receiver: TransferEngine!
        var time: TimeInterval = 0
        init(source: SourceFile, chunk: Int = Wire.chunk) throws {
            sender = try TransferEngine(role: .sender, sources: [source], sendChunk: chunk, now: { [weak self] in self?.time ?? 0 },
                send: { [weak self] in self?.toReceiver.append($0) }, event: { [weak self] in self?.events.append($0) })
            receiver = try TransferEngine(role: .receiver, sources: [], now: { [weak self] in self?.time ?? 0 },
                send: { [weak self] in self?.toSender.append($0) }, event: { [weak self] in self?.events.append($0) })
        }
        func step() {
            if !toSender.isEmpty { sender.input(toSender.removeFirst()) }
            peak = max(peak, sender.outstandingBytes)
            if !toReceiver.isEmpty { receiver.input(toReceiver.removeFirst()) }
            sender.tick(); receiver.tick()
        }
        func drain() {
            for _ in 0..<20_000 {
                if toSender.isEmpty && toReceiver.isEmpty && !sender.active && !receiver.active { return }
                step()
            }
            XCTFail("Protocol did not finish")
        }
    }
    func testWindowDiskAndEndToEnd() throws {
        let folder = try temporary()
        let data = sample(Wire.checksumBlock + Wire.chunk + 13)
        let url = folder.appendingPathComponent("original.bin"); try data.write(to: url)
        let source = try SourceFile(url: url, index: 0)
        let link = try Link(source: source)
        try link.sender.announce(); link.step()
        let destination = try ReceiveDestination(file: source.file, finalURL: folder.appendingPathComponent("received.bin"))
        try link.receiver.request(destination)
        // Deliver request, metadata and ready, then withhold ACKs.
        link.step(); link.step(); link.step()
        XCTAssertLessThanOrEqual(link.sender.outstandingBytes, Wire.window * Wire.chunk)
        XCTAssertFalse(FileManager.default.fileExists(atPath: destination.finalURL.path))
        link.drain()
        XCTAssertEqual(try Data(contentsOf: destination.finalURL), data)
        XCTAssertEqual(link.peak, Wire.window * Wire.chunk)
        XCTAssertEqual(link.events.filter { if case .completed = $0 { return true }; return false }.count, 2)
        XCTAssertFalse(FileManager.default.fileExists(atPath: destination.partialURL.path))
    }
    func testZeroByteFile() throws {
        let folder = try temporary(), url = folder.appendingPathComponent("empty.txt")
        try Data().write(to: url)
        let source = try SourceFile(url: url, index: 0), link = try Link(source: source, chunk: 65_536)
        try link.sender.announce(); link.step()
        let d = try ReceiveDestination(file: source.file, finalURL: folder.appendingPathComponent("output.txt"))
        try link.receiver.request(d); link.drain()
        XCTAssertEqual(try Data(contentsOf: d.finalURL), Data())
    }
    func testCorruptBytesNeverPublished() throws {
        let folder = try temporary(), url = folder.appendingPathComponent("source.bin")
        try sample(12345).write(to: url)
        let source = try SourceFile(url: url, index: 0), link = try Link(source: source)
        try link.sender.announce(); link.step()
        let d = try ReceiveDestination(file: source.file, finalURL: folder.appendingPathComponent("result.bin"))
        try link.receiver.request(d)
        var corrupted = false
        for _ in 0..<100 {
            if let i = link.toReceiver.firstIndex(where: { if case .binary = $0 { return true }; return false }), !corrupted {
                if case .binary(var bytes) = link.toReceiver[i] {
                    bytes[0] ^= 0xff; link.toReceiver[i] = .binary(bytes); corrupted = true
                }
            }
            link.step()
        }
        XCTAssertTrue(corrupted)
        XCTAssertFalse(FileManager.default.fileExists(atPath: d.finalURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: d.partialURL.path))
        XCTAssertTrue(link.events.contains { if case .failed(let text, _) = $0 { return text.contains("integrity") }; return false })
    }
    func testResumeReplaysPartialChecksumBlock() throws {
        let folder = try temporary(), url = folder.appendingPathComponent("large.bin")
        let bytes = sample(2 * Wire.checksumBlock + 17); try bytes.write(to: url)
        let source = try SourceFile(url: url, index: 0), link = try Link(source: source)
        try link.sender.announce(); link.step()
        let d = try ReceiveDestination(file: source.file, finalURL: folder.appendingPathComponent("output.bin"))
        try link.receiver.request(d)
        for _ in 0..<100 {
            link.step()
            if d.offset >= Wire.checksumBlock + Wire.chunk { break }
        }
        XCTAssertGreaterThan(d.offset, Wire.checksumBlock)
        XCTAssertEqual(d.checkpointOffset, Wire.checksumBlock)
        let saved = link.receiver.detach(preserve: true)
        _ = link.sender.detach(preserve: false)
        XCTAssertEqual(saved?.offset, Wire.checksumBlock)
        let next = try Link(source: source, chunk: 65_536)
        try next.sender.announce(); next.step()
        try next.receiver.request(XCTUnwrap(saved)); next.drain()
        XCTAssertEqual(try Data(contentsOf: d.finalURL), bytes)
    }
    func testCancelBarrierAndTimeout() throws {
        let folder = try temporary(), url = folder.appendingPathComponent("source.bin")
        try sample(Wire.checksumBlock + 1).write(to: url)
        let source = try SourceFile(url: url, index: 0), link = try Link(source: source)
        try link.sender.announce(); link.step()
        let d = try ReceiveDestination(file: source.file, finalURL: folder.appendingPathComponent("result.bin"))
        try link.receiver.request(d); link.step(); link.step(); link.step()
        link.receiver.cancel()
        XCTAssertTrue(link.receiver.active)
        XCTAssertFalse(FileManager.default.fileExists(atPath: d.partialURL.path))
        link.drain()
        XCTAssertFalse(link.receiver.active)
        let d2 = try ReceiveDestination(file: source.file, finalURL: d.finalURL)
        try link.receiver.request(d2)
        link.time = 31; link.receiver.tick()
        XCTAssertTrue(link.events.contains { if case .failed(_, true) = $0 { return true }; return false })
    }
    func testExistingDestinationNeverOverwritten() throws {
        let folder = try temporary(), url = folder.appendingPathComponent("existing")
        try Data("original".utf8).write(to: url)
        let f = SharedFile(id: try Wire.id(), index: 0, name: "existing", size: 0)
        XCTAssertThrowsError(try ReceiveDestination(file: f, finalURL: url))
        XCTAssertEqual(try Data(contentsOf: url), Data("original".utf8))
    }
    func testBadAcknowledgementRejected() throws {
        let folder = try temporary(), url = folder.appendingPathComponent("source")
        try sample(100).write(to: url)
        let source = try SourceFile(url: url, index: 0), link = try Link(source: source)
        try link.sender.announce(); link.step()
        let d = try ReceiveDestination(file: source.file, finalURL: folder.appendingPathComponent("result"))
        try link.receiver.request(d)
        // Request, preparing, metadata, and ready.
        link.step(); link.step(); link.step()
        link.sender.input(.control(try Control("ack", id: source.file.id, offset: 101).encode()))
        XCTAssertTrue(link.events.contains { if case .failed(_, false) = $0 { return true }; return false })
    }
}
