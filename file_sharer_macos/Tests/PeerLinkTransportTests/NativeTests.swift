import XCTest
import PeerLinkCore
@testable import PeerLinkTransport

final class NativeTests: XCTestCase {
    func testTurnValidation() {
        XCTAssertEqual(IceServer.parse([["urls": ["turn:turn.cloudflare.com:3478?transport=udp"], "username": "temporary", "credential": "secret"]]).count, 1)
        XCTAssertTrue(IceServer.parse([["urls": ["turn:untrusted.example:3478?transport=udp"], "username": "temporary", "credential": "secret"]]).isEmpty)
    }
}

extension NativeTests {
    /// Real libwebrtc peers on separate native connections, not a mocked data channel.
    /// No external STUN/TURN service or production room is involved.
    func testNativeWebRTCLoopbackFileTransfer() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let bytes = Data((0..<(Wire.checksumBlock + 17)).map { UInt8(truncatingIfNeeded: $0 &* 19) })
        let url = dir.appendingPathComponent("source.bin"), destination = dir.appendingPathComponent("received.bin")
        try bytes.write(to: url)
        let source = try SourceFile(url: url, index: 0)
        let queue = DispatchQueue(label: "peerlink.native.test")
        let transferred = expectation(description: "Native encrypted data channel transferred and verified file")
        var sender: NativePeer?, receiver: NativePeer?
        var sendEngine: TransferEngine?, receiveEngine: TransferEngine?
        var delayedSender: [Frame] = [], delayedReceiver: [Frame] = []
        var didComplete = false
        var didFail = false
        var counts: [String: Int] = [:]
        func count(_ k: String) { counts[k, default: 0] += 1 }
        let fail: (String) -> Void = { message in
            if !didFail { didFail = true; XCTFail(message); if !didComplete { didComplete = true; transferred.fulfill() } }
        }
        try queue.sync {
            receiver = try NativePeer(queue: queue, servers: [],
                onCandidate: { count("receiver candidates"); sender?.candidate($0) },
                onDescription: { _, sdp in count("answer"); sender?.acceptAnswer(sdp) },
                onOpen: { chunk in
                    count("open"); counts["receiver send chunk bytes"] = chunk; do {
                        receiveEngine = try TransferEngine(role: .receiver, sources: [], sendChunk: chunk,
                            send: { frame in try receiver?.send(frame) },
                            event: { event in
                                do {
                                    switch event {
                                    case .manifest(let files):
                                        let d = try ReceiveDestination(file: XCTUnwrap(files.first), finalURL: destination)
                                        try receiveEngine?.request(d)
                                    case .failed(let reason, _): fail(reason)
                                    default: break
                                    }
                                } catch { fail(error.localizedDescription) }
                            })
                        delayedReceiver.forEach { receiveEngine?.input($0) }; delayedReceiver = []
                    } catch { fail(error.localizedDescription) }
                },
                onFrame: { frame in
                    if let receiveEngine { receiveEngine.input(frame) } else { delayedReceiver.append(frame) }
                }, onFailure: fail)
            sender = try NativePeer(queue: queue, servers: [],
                onCandidate: { count("sender candidates"); receiver?.candidate($0) },
                onDescription: { _, sdp in count("offer"); receiver?.answer(sdp) },
                onOpen: { chunk in
                    count("open"); counts["sender send chunk bytes"] = chunk; do {
                        sendEngine = try TransferEngine(role: .sender, sources: [source], sendChunk: chunk,
                            send: { frame in try sender?.send(frame) },
                            event: { event in
                                switch event {
                                case .completed:
                                    if !didComplete { didComplete = true; transferred.fulfill() }
                                case .failed(let reason, _): fail(reason)
                                default: break
                                }
                            })
                        try sendEngine?.announce()
                        delayedSender.forEach { sendEngine?.input($0) }; delayedSender = []
                    } catch { fail(error.localizedDescription) }
                },
                onFrame: { frame in
                    if let sendEngine { sendEngine.input(frame) } else { delayedSender.append(frame) }
                }, onFailure: fail)
            sender?.offer()
        }
        wait(for: [transferred], timeout: 20)
        queue.sync {
            _ = sendEngine?.detach(preserve: false)
            _ = receiveEngine?.detach(preserve: false)
            sender?.close(); receiver?.close()
            sendEngine = nil; receiveEngine = nil; sender = nil; receiver = nil
            XCTAssertFalse(didFail, "\(counts)")
            print("Native loopback diagnostics: \(counts)")
        }
        XCTAssertEqual(try Data(contentsOf: destination), bytes)
    }
}

extension NativeTests {
    /// Opt-in production smoke test: create a random, empty room and immediately
    /// close it. No TURN request, user file, or existing room is touched.
    func testLiveSignalingRoomClaim() throws {
        guard ProcessInfo.processInfo.environment["PEERLINK_LIVE_TEST"] == "1" else {
            throw XCTSkip("Opt-in only: set PEERLINK_LIVE_TEST=1 for a real production WebSocket room claim.")
        }
        let queue = DispatchQueue(label: "peerlink.live.smoke")
        let reached = expectation(description: "Production signaling acknowledged room")
        var client: SignalingClient?
        let code = try Wire.code(), token = try Wire.id()
        var outcome: String?
        queue.sync {
            client = SignalingClient(queue: queue, room: code, role: .sender,
                onOpen: {
                    if client?.send("join", ["reconnectToken": token, "attempt": 1, "resume": false]) != true {
                        outcome = "could not send join"; reached.fulfill()
                    }
                }, onMessage: { m in
                    if outcome == nil { outcome = m.type; reached.fulfill() }
                }, onClose: { reason in
                    if outcome == nil { outcome = reason; reached.fulfill() }
                })
            client?.open()
        }
        wait(for: [reached], timeout: 25)
        queue.sync { client?.close(); client = nil; XCTAssertEqual(outcome, "room_created") }
    }
}

extension NativeTests {
    func testLocalSignalingWebSocketAndTurnEnvelope() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let process = Process(), pipe = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["node", root.appendingPathComponent("scripts/signaling-fixture.mjs").path]
        process.standardOutput = pipe
        try process.run()
        defer { if process.isRunning { process.terminate(); process.waitUntilExit() } }
        var portLine = Data()
        while let char = try pipe.fileHandleForReading.read(upToCount: 1), !char.isEmpty, char != Data([10]), portLine.count < 8 {
            portLine.append(char)
        }
        let port = try XCTUnwrap(Int(String(decoding: portLine, as: UTF8.self)))
        let queue = DispatchQueue(label: "peerlink.local.signal.test")
        let result = expectation(description: "Local server accepted Origin, join, and TURN request")
        var client: SignalingClient?, outcome: String?
        let code = try Wire.code(), token = try Wire.id()
        queue.sync {
            client = SignalingClient(queue: queue, room: code, role: .sender, url: URL(string: "ws://127.0.0.1:\(port)/signaling")!,
                onOpen: { _ = client?.send("join", ["reconnectToken": token, "attempt": 1, "resume": false]) },
                onMessage: { m in
                    if m.type == "room_created" { _ = client?.send("turn_request", 1) }
                    else if m.type == "turn_response", outcome == nil {
                        let payload = m.payload as? [String: Any]
                        outcome = IceServer.parse(payload?["iceServers"]).count == 1 ? "success" : "invalid ICE servers"
                        result.fulfill()
                    }
                }, onClose: { reason in if outcome == nil { outcome = reason; result.fulfill() } })
            client?.open()
        }
        wait(for: [result], timeout: 10)
        queue.sync { client?.close(); client = nil; XCTAssertEqual(outcome, "success") }
    }
}
