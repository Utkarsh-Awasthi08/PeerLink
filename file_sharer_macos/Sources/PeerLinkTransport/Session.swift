import Foundation
import PeerLinkCore

public struct SessionState {
    public var room: String?
    public var role: TransferRole?
    public var roomConfirmed = false
    public var status = "Choose Send or Receive."
    public var connected = false
    public var busy = false
    public var paused = false
    public var canRetry = false
    public var files: [SharedFile] = []
    public var file: SharedFile?
    public var bytes = 0
    public var speed = 0.0
    public var remaining: TimeInterval?
    public var path: String?
    public var verified: Set<String> = []
    public var savedURL: URL?
    public init(room: String? = nil, role: TransferRole? = nil, status: String = "Choose Send or Receive.", files: [SharedFile] = []) {
        self.room = room; self.role = role; self.status = status; self.files = files
    }
    public var progress: Double { file.map { $0.size == 0 ? (verified.contains($0.id) ? 1 : 0) : min(1, Double(bytes) / Double($0.size)) } ?? 0 }

}

/// One room, one WebRTC channel, one active file. All signaling, peer and
/// transfer state runs on this queue even when the SwiftUI window is inactive.
public final class PeerSession {
    private let queue = DispatchQueue(label: "app.peerlink.transfer", qos: .userInitiated)
    private let publish: (SessionState) -> Void
    private let url: URL
    private let origin: String
    private var state = SessionState()
    private var sources: [SourceFile] = []
    private var claim = ""
    private var attempt = 0
    private var confirmed = false
    private var generation = 0
    private var peerGeneration = 0
    private var signal: SignalingClient?
    private var peer: NativePeer?
    private var engine: TransferEngine?
    private var partial: ReceiveDestination?
    private var candidates: [[String: Any]] = []
    private var retries = 0
    private var retryAt: TimeInterval?
    private var deadline: TimeInterval?
    private var nextHeartbeat = 0.0
    private var nextStats = 0.0
    private var turnEnabled = false
    private var turnRequest = 0
    private var pendingTurn: (id: Int, until: TimeInterval, run: ([IceServer]) -> Void)?
    private var intentional = false
    private var endAction: (() -> Void)?
    private var timer: DispatchSourceTimer?
    private var activity: NSObjectProtocol?
    private var metric = TransferRate()
    private var metricStarted = false
    private var initialProgress = false
    private var metricPaused = false

    private func resetMetric() {
        metric.reset(); metricStarted = false
        state.speed = 0; state.remaining = nil
    }
    @discardableResult private func sampleMetric() -> Bool {
        guard metricStarted, !metricPaused, state.busy, let file = state.file else { return false }
        guard let sample = metric.sample(time: time * 1000, bytes: state.bytes, total: file.size) else { return false }
        state.speed = sample.speed; state.remaining = sample.eta
        return true
    }
    private var lastPublish = 0.0
    private var time: TimeInterval { ProcessInfo.processInfo.systemUptime }

    public init(url: URL = SignalingClient.productionURL, origin: String = SignalingClient.productionOrigin,
                publish: @escaping (SessionState) -> Void) {
        self.url = url; self.origin = origin; self.publish = publish
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + .milliseconds(250), repeating: .milliseconds(250), leeway: .milliseconds(50))
        timer.setEventHandler { [weak self] in self?.tick() }
        self.timer = timer; timer.resume()
    }

    deinit {
        timer?.cancel()
        signal?.close(); peer?.close()
        _ = engine?.detach(preserve: false); partial?.discard()
        if let activity { ProcessInfo.processInfo.endActivity(activity) }
    }

    private func update(_ message: String? = nil) {
        if let message { state.status = message }
        lastPublish = time; publish(state)
    }

    public func startSending(_ urls: [URL]) {
        queue.async { [weak self] in
            guard let self else { return }
            do {
                let sources = try urls.enumerated().map { try SourceFile(url: $0.element, index: $0.offset) }
                guard !sources.isEmpty else { throw PeerLinkError.invalid("Choose at least one file.") }
                let files = try Wire.validate(sources.map(\.file))
                let code = try Wire.code(), token = try Wire.id()
                self.reset(); self.sources = sources; self.claim = token
                self.state = SessionState(room: code, role: .sender, status: "Creating a secure room…", files: files)
                self.connect()
            } catch { self.update(error.localizedDescription) }
        }
    }
    public func addFiles(_ urls: [URL]) {
        queue.async { [weak self] in
            guard let self, self.state.role == .sender, self.state.connected, let engine = self.engine, !engine.active else { return }
            do {
                let additions = try urls.enumerated().map { try SourceFile(url: $0.element, index: self.sources.count + $0.offset) }
                try engine.addSources(additions)
                self.sources += additions; self.state.files = self.sources.map(\.file)
                self.update("Files added to the room.")
            } catch { self.update("Could not add files: \(error.localizedDescription)") }
        }
    }
    public func togglePause() {
        queue.async { [weak self] in
            guard let self, let engine = self.engine else { return }
            do { try engine.setPaused(!self.state.paused) }
            catch { self.peerLost(error.localizedDescription) }
        }
    }
    public func startReceiving(_ code: String) {
        queue.async { [weak self] in
            guard let self else { return }
            let code = code.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard Wire.validCode(code) else { self.update("Enter the 10-character invite code from the sender."); return }
            do {
                let token = try Wire.id()
                self.reset(); self.claim = token
                self.state = SessionState(room: code, role: .receiver, status: "Joining room…")
                self.connect()
            } catch { self.update(error.localizedDescription) }
        }
    }
    public func download(_ file: SharedFile, to url: URL) {
        queue.async { [weak self] in
            guard let self, self.state.connected, let engine = self.engine, !engine.active, self.state.role == .receiver else { return }
            do {
                self.partial?.discard(); self.partial = nil
                let destination = try ReceiveDestination(file: file, finalURL: url)
                try engine.request(destination)
            } catch { self.update("Cannot start download: \(error.localizedDescription)") }
        }
    }
    public func cancel() {
        queue.async { [weak self] in
            guard let self else { return }
            self.partial?.discard(); self.partial = nil
            self.engine?.cancel()
        }
    }
    public func retry() {
        queue.async { [weak self] in
            guard let self, self.state.room != nil, !self.intentional else { return }
            self.retries = 0; self.state.canRetry = false; self.retryAt = nil
            self.connect()
        }
    }
    public func disconnect(kick: Bool = false) {
        queue.async { [weak self] in
            guard let self else { return }
            if self.endAction != nil { return }
            let keepSources = kick && self.state.role == .sender
            self.intentional = true; self.retryAt = nil; self.deadline = nil
            self.state.connected = false; self.state.canRetry = false; self.update("Closing the session…")
            let finish: () -> Void = { [weak self] in
                guard let self else { return }
                let oldSources = self.sources
                self.reset(); self.state = SessionState()
                if keepSources {
                    do {
                        self.sources = oldSources; self.claim = try Wire.id()
                        self.state = SessionState(room: try Wire.code(), role: .sender, status: "Creating a new invite…", files: oldSources.map(\.file))
                        self.connect()
                    } catch { self.update(error.localizedDescription) }
                } else { self.update("Session closed.") }
            }
            self.endAction = finish
            if self.state.role == .sender { _ = self.signal?.send("kick_receiver") }
            if let engine = self.engine, self.peer?.isOpen == true { engine.endSession(reason: kick ? "kick" : "disconnect") }
            else { self.finishEnd() }
        }
    }

    /// Orderly app termination: stop native resources and remove unpublished
    /// data. A hard kill/power loss cannot run this cleanup.
    public func shutdown() {
        queue.sync { reset(); timer?.cancel(); timer = nil }
    }

    private func finishEnd() {
        let action = endAction; endAction = nil; action?()
    }

    private func reset() {
        generation += 1; peerGeneration += 1
        retryAt = nil; deadline = nil; pendingTurn = nil; endAction = nil
        signal?.close(); signal = nil
        clearPeer(preserve: false)
        partial?.discard(); partial = nil
        claim = ""; attempt = 0; confirmed = false; retries = 0; intentional = false
        sources = []; candidates = []; turnEnabled = false
    }
    private func connect() {
        guard let room = state.room, let role = state.role, !intentional else { return }
        generation += 1; let gen = generation
        signal?.close(); signal = nil
        if peer?.isOpen != true { clearPeer(preserve: true) }
        pendingTurn = nil; turnEnabled = false; deadline = time + 20; retryAt = nil
        state.canRetry = false
        if !state.connected { update("Connecting to signaling server…") }
        attempt += 1
        let client = SignalingClient(queue: queue, room: room, role: role, url: url, origin: origin,
            onOpen: { [weak self] in
                guard let self, self.generation == gen, !self.intentional else { return }
                self.nextHeartbeat = self.time + 30
                if self.signal?.send("join", ["reconnectToken": self.claim, "attempt": self.attempt, "resume": self.confirmed]) != true {
                    self.signalLost("Could not send room claim.")
                }
            }, onMessage: { [weak self] m in
                guard let self, self.generation == gen, !self.intentional else { return }
                self.handle(m)
            }, onClose: { [weak self] reason in
                guard let self, self.generation == gen, !self.intentional else { return }
                self.signalLost(reason)
            })
        signal = client; client.open()
    }
    private func signalLost(_ reason: String) {
        signal?.close(); signal = nil; pendingTurn = nil; deadline = nil
        if state.connected && state.role == .receiver { return } // file data channel is independent
        scheduleRetry(reason)
    }
    private func scheduleRetry(_ reason: String) {
        guard !intentional, retryAt == nil else { return }
        let delays: [Double] = [1, 2, 4, 8]
        guard retries < delays.count else {
            if !state.connected { state.canRetry = true; update("\(reason) Retry the same invite or ask the sender for a new one.") }
            return
        }
        retryAt = time + delays[retries]; retries += 1
        if !state.connected { update("Connection interrupted. Reconnecting (\(retries)/4)…") }
    }
    private func terminal(_ message: String) {
        reset(); state = SessionState(status: message); update()
    }
    private func handle(_ m: Signal) {
        switch m.type {
        case "room_created", "room_joined":
            confirmed = true; state.roomConfirmed = true
            turnEnabled = (m.payload as? [String: Any])?["turnEnabled"] as? Bool == true
            if m.type == "room_created" {
                retries = 0; deadline = nil
                if !state.connected { update("Room ready. Share the invite code with your receiver.") }
            } else {
                deadline = time + 30; update("Establishing encrypted connection…")
            }
        case "join":
            guard state.role == .sender else { return }
            beginNegotiation(offer: nil)
        case "offer":
            guard state.role == .receiver, let payload = m.payload as? [String: Any], let sdp = payload["sdp"] as? String else { return }
            beginNegotiation(offer: sdp)
        case "answer":
            guard state.role == .sender, let payload = m.payload as? [String: Any], let sdp = payload["sdp"] as? String else { return }
            peer?.acceptAnswer(sdp)
        case "ice-candidate":
            guard let payload = m.payload as? [String: Any] else { return }
            if let peer { peer.candidate(payload) }
            else if candidates.count < 100 { candidates.append(payload) }
        case "turn_response":
            guard let request = pendingTurn, m.role == state.role?.rawValue,
                  let payload = m.payload as? [String: Any], payload["requestId"] as? Int == request.id else { return }
            pendingTurn = nil; request.run(IceServer.parse(payload["iceServers"]))
        case "kicked", "resume_rejected":
            terminal("This sharing session was ended or replaced. Ask the sender for a new invite.")
        case "room_not_found", "room_full":
            signalLost(m.type == "room_full" ? "Room already has a receiver." : "Room not found.")
        case "code_taken":
            if state.role == .sender && !confirmed {
                do { state.room = try Wire.code(); state.roomConfirmed = false; claim = try Wire.id(); attempt = 0; signalLost("Invite was already in use.") }
                catch { terminal(error.localizedDescription) }
            } else { signalLost("Room claim is busy.") }
        default: break
        }
    }
    private func beginNegotiation(offer: String?) {
        // Save early trickled candidates for the first peer; discard old ones
        // when replacing an already existing generation.
        let early = peer == nil ? candidates : []
        clearPeer(preserve: true); candidates = early
        state.connected = false; update("Establishing encrypted connection…")
        deadline = time + 30
        let gen = peerGeneration
        let create: ([IceServer]) -> Void = { [weak self] turn in
            guard let self, self.peerGeneration == gen, !self.intentional else { return }
            do {
                let peer = try NativePeer(queue: self.queue, servers: IceServer.stun + turn,
                    onCandidate: { [weak self] p in
                        guard let self, self.peerGeneration == gen else { return }
                        _ = self.signal?.send("ice-candidate", p)
                    }, onDescription: { [weak self] type, sdp in
                        guard let self, self.peerGeneration == gen else { return }
                        _ = self.signal?.send(type, ["type": type, "sdp": sdp])
                    }, onOpen: { [weak self] chunk in
                        guard let self, self.peerGeneration == gen else { return }
                        self.openChannel(chunk: chunk)
                    }, onFrame: { [weak self] frame in
                        guard let self, self.peerGeneration == gen else { return }
                        self.engine?.input(frame); self.refreshBusy()
                    }, onFailure: { [weak self] reason in
                        guard let self, self.peerGeneration == gen else { return }
                        self.peerLost(reason)
                    })
                self.peer = peer
                let early = self.candidates; self.candidates = []; early.forEach(peer.candidate)
                if let offer { peer.answer(offer) } else { peer.offer() }
                self.deadline = self.time + 30
            } catch { self.peerLost(error.localizedDescription) }
        }
        turnRequest += 1
        if turnEnabled, signal?.send("turn_request", turnRequest) == true {
            pendingTurn = (turnRequest, time + 6, create)
        } else { create([]) }
    }

    private func openChannel(chunk: Int) {
        guard let role = state.role, engine == nil else { return }
        let gen = peerGeneration
        do {
            let engine = try TransferEngine(role: role, sources: sources, sendChunk: chunk, send: { [weak self] frame in
                guard let self, self.peerGeneration == gen, let peer = self.peer else { throw PeerLinkError.connection("Peer disconnected.") }
                try peer.send(frame)
            }, event: { [weak self] event in
                guard let self, self.peerGeneration == gen else { return }
                self.transferEvent(event)
            })
            self.engine = engine; deadline = nil; retries = 0; retryAt = nil
            state.connected = true; state.canRetry = false; state.path = nil; nextStats = time
            update("Peer connected. Ready to transfer.")
            if role == .sender { try engine.announce() }
        } catch { peerLost(error.localizedDescription) }
    }
    private func transferEvent(_ e: TransferEvent) {
        switch e {
        case .manifest(let files):
            state.files = files; update(files.isEmpty ? "The sender has not shared any files." : "Choose a file to download.")
            if let d = partial {
                partial = nil
                if files.contains(d.file), let engine {
                    do { try engine.request(d); update("Resuming from the saved checksum checkpoint…") }
                    catch { d.discard(); update("Could not resume: \(error.localizedDescription)") }
                } else { d.discard(); update("Shared files changed; select a file to start again.") }
            }
        case .started(let file):
            state.paused = false
            state.file = file; state.verified.remove(file.id); state.savedURL = nil; state.bytes = 0
            resetMetric(); state.busy = true; initialProgress = true; metricPaused = false
            beginActivity(); update(state.role == .sender ? "Sending file…" : "Receiving file…")
        case .progress(let file, let bytes):
            state.file = file; state.bytes = bytes
            // The engine first emits an initial/resume offset, not newly transferred bytes.
            if initialProgress { initialProgress = false }
            else if !metricPaused { metricStarted = true; sampleMetric() }
            if time - lastPublish >= 0.1 { update() }
        case .completed(let file, let url):
            state.file = file; state.bytes = file.size; state.verified.insert(file.id); state.savedURL = url
            resetMetric(); state.busy = false; endActivity()
            update(url == nil ? "File sent and verified by the receiver." : "File verified and saved to your chosen location.")
        case .cancelled:
            state.paused = false
            resetMetric(); partial?.discard(); partial = nil; endActivity(); update("Transfer cancelled. You can request a file again.")
        case .paused(let paused):
            state.paused = paused; metricPaused = paused; resetMetric()
            update(paused ? "Transfer paused." : (state.role == .sender ? "Sending file…" : "Receiving file…"))
        case .failed(let message, let recoverable):
            if intentional { finishEnd(); return }
            if recoverable { peerLost(message) }
            else {
                clearPeer(preserve: false)
                state.connected = false; state.canRetry = true
                update("Transfer failed: \(message) Retry the connection.")
            }
        case .peerEnded(let reason):
            if intentional { finishEnd() }
            else { terminal(reason == "kick" ? "The sender ended this invite." : "The peer deliberately disconnected.") }
        case .endAcknowledged: finishEnd()
        }
    }
    private func clearPeer(preserve: Bool) {
        peerGeneration += 1; pendingTurn = nil
        if let d = engine?.detach(preserve: preserve) { partial?.discard(); partial = d }
        engine = nil
        peer?.close(); peer = nil; candidates = []
        if !preserve { partial?.discard(); partial = nil }
        state.connected = false; state.busy = false; state.paused = false; state.path = nil; resetMetric()
        endActivity()
    }
    private func peerLost(_ reason: String) {
        if intentional { finishEnd(); return }
        _ = signal?.send("negotiation_failed")
        clearPeer(preserve: true); deadline = nil
        if state.role == .sender && signal?.isOpen == true && confirmed {
            update("Receiver connection interrupted. Waiting for the receiver to reconnect using this invite.")
        } else {
            signal?.close(); signal = nil; scheduleRetry(reason)
        }
    }
    private func refreshBusy() {
        let busy = engine?.active ?? false
        if busy != state.busy { state.busy = busy; if !busy { endActivity() }; update() }
    }
    private func beginActivity() {
        guard activity == nil else { return }
        // Scoped to a transfer. Protect against App Nap and idle sleep, not a
        // manually locked/sleeping machine, closed lid, shutdown or app quit.
        activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .idleSystemSleepDisabled], reason: "PeerLink file transfer")
        timer?.schedule(deadline: .now() + .milliseconds(20), repeating: .milliseconds(20), leeway: .milliseconds(10))
    }
    private func endActivity() {
        if let activity {
            ProcessInfo.processInfo.endActivity(activity); self.activity = nil
            timer?.schedule(deadline: .now() + .milliseconds(250), repeating: .milliseconds(250), leeway: .milliseconds(50))
        }
    }
    private func tick() {
        engine?.tick(); refreshBusy()
        if sampleMetric() { update() }
        if let retryAt, time >= retryAt { self.retryAt = nil; connect() }
        if let request = pendingTurn, time >= request.until { pendingTurn = nil; request.run([]) }
        if let deadline, time >= deadline {
            self.deadline = nil
            if state.connected { signalLost("Signaling timed out; existing data channel remains open.") }
            else if peer != nil || confirmed && state.role == .receiver { peerLost("Connection negotiation timed out.") }
            else { signalLost("Signaling timed out.") }
        }
        if signal?.isOpen == true, time >= nextHeartbeat {
            nextHeartbeat = time + 30
            if signal?.send("heartbeat") != true { signalLost("Signaling heartbeat failed.") }
        }
        if let peer, state.connected, time >= nextStats {
            nextStats = time + 5
            let gen = peerGeneration
            peer.selectedPath { [weak self] path in
                guard let self, self.peerGeneration == gen, path != self.state.path else { return }
                self.state.path = path; self.update()
            }
        }
    }
}
