// Test-only adapter: exchange protocol frames over stdin/stdout with the real
// browser Transfer implementation in Node. Never included in the Mac app.
import Foundation
import PeerLinkCore

func output(_ object: [String: Any]) throws {
    let data = try JSONSerialization.data(withJSONObject: object)
    FileHandle.standardOutput.write(data + Data([10]))
}
func frame(_ frame: Frame) throws {
    switch frame {
    case .control(let data): try output(["type": "control", "data": data.base64EncodedString()])
    case .binary(let data): try output(["type": "binary", "data": data.base64EncodedString()])
    }
}

do {
    let args = CommandLine.arguments
    guard args.count == 3, let role = TransferRole(rawValue: args[1]) else {
        throw PeerLinkError.invalid("Usage: ProtocolHarness sender|receiver file-path")
    }
    let url = URL(fileURLWithPath: args[2])
    var engine: TransferEngine!
    var done = false, failed = false
    engine = try TransferEngine(role: role, sources: role == .sender ? [try SourceFile(url: url, index: 0)] : [],
                               sendChunk: Wire.chunk, send: frame, event: { event in
        do {
            switch event {
            case .manifest(let files):
                guard let file = files.first else { throw PeerLinkError.invalid("Missing test file.") }
                try engine.request(ReceiveDestination(file: file, finalURL: url))
            case .completed: try output(["type": "done"]); done = true
            case .failed(let reason, _): try output(["type": "error", "message": reason]); failed = true
            default: break
            }
        } catch { try? output(["type": "error", "message": error.localizedDescription]); failed = true }
    })
    if role == .sender { try engine.announce() }
    while !done && !failed, let line = readLine() {
        guard let object = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: String],
              let encoded = object["data"], let data = Data(base64Encoded: encoded) else {
            throw PeerLinkError.invalid("Invalid test harness frame.")
        }
        engine.input(object["type"] == "binary" ? .binary(data) : .control(data))
        engine.tick()
    }
    if !done { exit(1) }
} catch {
    try? output(["type": "error", "message": error.localizedDescription])
    exit(1)
}
