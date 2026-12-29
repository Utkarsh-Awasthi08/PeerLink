import Foundation
import PeerLinkCore

public struct Signal {
    public let type: String
    public let room: String
    public let role: String
    public let payload: Any?
}

public struct IceServer: Equatable {
    public let urls: [String]
    public let username: String?
    public let credential: String?
    public init(urls: [String], username: String? = nil, credential: String? = nil) {
        self.urls = urls; self.username = username; self.credential = credential
    }
    public static let stun = [IceServer(urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"])]
    public static func parse(_ value: Any?) -> [IceServer] {
        guard let entries = value as? [[String: Any]], (1...4).contains(entries.count) else { return [] }
        var result: [IceServer] = [], hasTurn = false
        for entry in entries {
            guard let urls = entry["urls"] as? [String], (1...12).contains(urls.count) else { return [] }
            if urls.allSatisfy({ $0.range(of: #"^stun:stun\.cloudflare\.com:(3478|443)$"#, options: .regularExpression) != nil }) {
                result.append(IceServer(urls: urls))
            } else if urls.allSatisfy({ $0.range(of: #"^(turn:turn\.cloudflare\.com:(3478|443|80)\?transport=(udp|tcp)|turns:turn\.cloudflare\.com:(5349|443)\?transport=tcp)$"#, options: .regularExpression) != nil }),
                      let user = entry["username"] as? String, !user.trimmingCharacters(in: .whitespaces).isEmpty, user.count <= 256,
                      let password = entry["credential"] as? String, !password.trimmingCharacters(in: .whitespaces).isEmpty, password.count <= 512 {
                result.append(IceServer(urls: urls, username: user, credential: password)); hasTurn = true
            } else { return [] }
        }
        return hasTurn ? result : []
    }
}

/// Uses URLSession's actual WebSocket, not a browser. All callbacks run on the
/// session's serial queue. Credentials are held in memory only.
public final class SignalingClient: NSObject, URLSessionWebSocketDelegate {
    public static let productionURL = URL(string: "wss://peerlink-backend-fl6p.onrender.com/signaling")!
    public static let productionOrigin = "https://p2p-peer-link.vercel.app"
    private let queue: DispatchQueue
    private let room: String
    private let role: TransferRole
    private let url: URL
    private let origin: String
    private let onOpen: () -> Void
    private let onMessage: (Signal) -> Void
    private let onClose: (String) -> Void
    private var session: URLSession?
    private var socket: URLSessionWebSocketTask?
    private var pending: [String] = []
    private var sending = false
    public private(set) var isOpen = false

    public init(queue: DispatchQueue, room: String, role: TransferRole, url: URL = productionURL, origin: String = productionOrigin,
                onOpen: @escaping () -> Void, onMessage: @escaping (Signal) -> Void, onClose: @escaping (String) -> Void) {
        self.queue = queue; self.room = room; self.role = role; self.url = url; self.origin = origin
        self.onOpen = onOpen; self.onMessage = onMessage; self.onClose = onClose
    }

    public func open() {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 20
        config.urlCache = nil; config.httpCookieStorage = nil
        var request = URLRequest(url: url)
        // Existing server allowlist accepts the PeerLink frontend origin.
        // Origin is not authentication: backend still binds each socket to its claim.
        request.setValue(origin, forHTTPHeaderField: "Origin")
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        self.session = session
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = 64 * 1024
        self.socket = socket; socket.resume(); read(socket)
    }

    @discardableResult public func send(_ type: String, _ payload: Any? = nil) -> Bool {
        guard isOpen, pending.count < 128 else { return false }
        var object: [String: Any] = ["type": type, "code": room, "role": role.rawValue]
        if let payload { object["payload"] = payload }
        guard let data = try? JSONSerialization.data(withJSONObject: object), data.count <= 64 * 1024,
              let string = String(data: data, encoding: .utf8) else { return false }
        pending.append(string); flush(); return true
    }

    private func flush() {
        guard !sending, let socket, isOpen, !pending.isEmpty else { return }
        sending = true
        let next = pending.removeFirst()
        socket.send(.string(next)) { [weak self, weak socket] error in
            self?.queue.async {
                guard let self, let socket, self.socket === socket else { return }
                self.sending = false
                if let error { self.fail(Self.explain(error)) }
                else { self.flush() }
            }
        }
    }

    private func read(_ socket: URLSessionWebSocketTask) {
        socket.receive { [weak self, weak socket] result in
            self?.queue.async {
                guard let self, let socket, self.socket === socket else { return }
                switch result {
                case .failure(let error): self.fail(Self.explain(error))
                case .success(let message):
                    guard case .string(let string) = message,
                          let data = string.data(using: .utf8), data.count <= 64 * 1024,
                          let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                          let type = json["type"] as? String, let code = json["code"] as? String, code == self.room,
                          let role = json["role"] as? String else {
                        self.fail("Invalid message from signaling server."); return
                    }
                    self.onMessage(Signal(type: type, room: code, role: role, payload: json["payload"]))
                    if self.socket === socket { self.read(socket) }
                }
            }
        }
    }

    private static func explain(_ error: Error) -> String {
        let e = error as NSError
        guard e.domain == NSURLErrorDomain else { return "Signaling connection interrupted (\(e.code))." }
        switch e.code {
        case NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed: return "Cannot resolve the signaling hostname. Check DNS and your internet connection."
        case NSURLErrorNotConnectedToInternet: return "No internet connection. Reconnect to Wi-Fi or Ethernet."
        case NSURLErrorTimedOut: return "Signaling timed out. The backend may be starting up."
        case NSURLErrorSecureConnectionFailed, NSURLErrorServerCertificateUntrusted: return "Could not establish a trusted TLS signaling connection."
        case NSURLErrorCannotConnectToHost: return "Cannot reach the signaling server. Check the network or server status."
        default: return "Signaling connection closed or unavailable (network error \(e.code))."
        }
    }

    private func fail(_ message: String) { close(); onClose(message) }
    public func close() {
        let old = socket; socket = nil; isOpen = false; pending = []; sending = false
        old?.cancel(with: .normalClosure, reason: nil)
        session?.invalidateAndCancel(); session = nil
    }
    public func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        queue.async { [weak self] in
            guard let self, self.socket === webSocketTask else { return }
            self.isOpen = true; self.onOpen()
        }
    }
    public func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                           didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        queue.async { [weak self] in
            guard let self, self.socket === webSocketTask else { return }
            self.fail("Signaling closed (\(closeCode.rawValue)). Check your network or invite.")
        }
    }
    public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        queue.async { [weak self] in
            guard let self, self.socket === task else { return }
            self.fail(error.map(Self.explain) ?? "Signaling connection closed.")
        }
    }
}
