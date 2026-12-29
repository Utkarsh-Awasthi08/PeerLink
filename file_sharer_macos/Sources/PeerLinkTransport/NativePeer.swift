import Foundation
import WebRTC
import PeerLinkCore

/// Native libwebrtc wrapper. All application callbacks are serialized onto the
/// session queue. The SDK handles SCTP, DTLS, ICE, STUN and TURN on native threads.
public final class NativePeer: NSObject, RTCPeerConnectionDelegate, RTCDataChannelDelegate {
    private static let factory: RTCPeerConnectionFactory = {
        RTCInitializeSSL()
        return RTCPeerConnectionFactory()
    }()
    private let queue: DispatchQueue
    private let onCandidate: ([String: Any]) -> Void
    private let onDescription: (String, String) -> Void
    private let onOpen: (Int) -> Void
    private let onFrame: (Frame) -> Void
    private let onFailure: (String) -> Void
    private var pc: RTCPeerConnection?
    private var channel: RTCDataChannel?
    private var pendingCandidates: [RTCIceCandidate] = []
    private var remoteSet = false
    private var remoteSDP: String?
    private var reportedOpen = false
    private var failed = false
    private var disconnectGeneration = 0
    private let incomingLock = NSLock()
    private var incomingBytes = 0
    private var incomingBinary = 0
    private var incomingControl = 0
    private var overflow = false
    private var acceptingFrames = true
    public var isOpen: Bool { channel?.readyState == .open }

    public init(queue: DispatchQueue, servers: [IceServer],
                onCandidate: @escaping ([String: Any]) -> Void, onDescription: @escaping (String, String) -> Void,
                onOpen: @escaping (Int) -> Void, onFrame: @escaping (Frame) -> Void, onFailure: @escaping (String) -> Void) throws {
        self.queue = queue; self.onCandidate = onCandidate; self.onDescription = onDescription
        self.onOpen = onOpen; self.onFrame = onFrame; self.onFailure = onFailure
        super.init()
        let config = RTCConfiguration()
        config.sdpSemantics = .unifiedPlan
        config.iceTransportPolicy = .all
        config.iceServers = servers.map { RTCIceServer(urlStrings: $0.urls, username: $0.username, credential: $0.credential) }
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        guard let connection = Self.factory.peerConnection(with: config, constraints: constraints, delegate: self) else {
            throw PeerLinkError.connection("Could not create a native WebRTC connection.")
        }
        pc = connection
    }

    public func offer() {
        guard let pc else { return }
        let config = RTCDataChannelConfiguration(); config.isOrdered = true
        guard let dc = pc.dataChannel(forLabel: "fileTransfer", configuration: config) else {
            failure("Could not create the file channel."); return
        }
        attach(dc)
        pc.offer(for: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)) { [weak self] sdp, error in
            self?.queue.async { [weak self] in
                guard let self, self.pc === pc else { return }
                guard let sdp, error == nil else { self.failure("Could not generate a WebRTC offer."); return }
                self.setLocal(sdp, type: "offer")
            }
        }
    }

    public func answer(_ sdp: String) {
        setRemote(sdp, type: .offer) { [weak self] in
            guard let self, let pc = self.pc else { return }
            pc.answer(for: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)) { [weak self] desc, error in
                self?.queue.async { [weak self] in
                    guard let self, self.pc === pc else { return }
                    guard let desc, error == nil else { self.failure("Could not generate a WebRTC answer."); return }
                    self.setLocal(desc, type: "answer")
                }
            }
        }
    }
    public func acceptAnswer(_ sdp: String) { setRemote(sdp, type: .answer) {} }

    private func setLocal(_ sdp: RTCSessionDescription, type: String) {
        guard let pc else { return }
        pc.setLocalDescription(sdp) { [weak self] error in
            self?.queue.async { [weak self] in
                guard let self, self.pc === pc else { return }
                if error != nil { self.failure("Could not apply local WebRTC description."); return }
                self.onDescription(type, sdp.sdp)
            }
        }
    }

    private func setRemote(_ sdp: String, type: RTCSdpType, done: @escaping () -> Void) {
        guard let pc, sdp.utf8.count <= 48 * 1024 else { failure("Invalid peer description."); return }
        remoteSDP = sdp
        pc.setRemoteDescription(RTCSessionDescription(type: type, sdp: sdp)) { [weak self] error in
            self?.queue.async { [weak self] in
                guard let self, self.pc === pc else { return }
                if error != nil { self.failure("Could not apply remote WebRTC description."); return }
                self.remoteSet = true
                let candidates = self.pendingCandidates; self.pendingCandidates = []
                candidates.forEach { self.add($0) }
                done()
            }
        }
    }

    public func candidate(_ payload: [String: Any]) {
        guard let sdp = payload["candidate"] as? String, !sdp.isEmpty, sdp.count <= 4096 else { return }
        let mid = payload["sdpMid"] as? String
        let index = payload["sdpMLineIndex"] as? Int ?? 0
        guard (0...65535).contains(index) else { return }
        // Ignore a candidate from an earlier ICE generation if ufrag is known.
        let fragment = payload["usernameFragment"] as? String
        if let fragment, let remoteSDP, !remoteSDP.components(separatedBy: .newlines).contains("a=ice-ufrag:\(fragment)") { return }
        let candidate = RTCIceCandidate(sdp: sdp, sdpMLineIndex: Int32(index), sdpMid: mid)
        if remoteSet { add(candidate) }
        else if pendingCandidates.count < 100 { pendingCandidates.append(candidate) }
        else { failure("Too many ICE candidates.") }
    }

    private func add(_ candidate: RTCIceCandidate) {
        // Stale network candidates may legitimately be rejected; other routes
        // are still tried and the host's negotiation deadline bounds the wait.
        pc?.add(candidate) { _ in }
    }

    private func attach(_ dc: RTCDataChannel) {
        guard dc.label == "fileTransfer", channel == nil else { dc.close(); return }
        channel = dc; dc.delegate = self
        stateChanged(dc)
    }
    private func stateChanged(_ dc: RTCDataChannel) {
        guard channel === dc else { return }
        if dc.readyState == .open && !reportedOpen {
            reportedOpen = true
            let size = Wire.selectChunk(remoteSDP: remoteSDP)
            guard size > 0 else { failure("Peer's SCTP message size is too small."); return }
            // Native RTC's default send queue is bounded by receiver credits.
            onOpen(size)
        } else if dc.readyState == .closed || dc.readyState == .closing {
            failure("Data channel interrupted.")
        }
    }
    public func send(_ frame: Frame) throws {
        guard let channel, channel.readyState == .open else { throw PeerLinkError.connection("Data channel closed.") }
        let data: Data, binary: Bool
        switch frame {
        case .binary(let bytes): data = bytes; binary = true
        case .control(let bytes): data = bytes; binary = false
        }
        guard channel.sendData(RTCDataBuffer(data: data, isBinary: binary)) else {
            throw PeerLinkError.connection("WebRTC send buffer rejected data.")
        }
    }

    private func failure(_ message: String) {
        guard pc != nil, !failed else { return }
        failed = true; onFailure(message)
    }
    public func close() {
        incomingLock.lock(); acceptingFrames = false; incomingLock.unlock()
        disconnectGeneration += 1
        let dc = channel; channel = nil; dc?.delegate = nil; dc?.close()
        let old = pc; pc = nil; old?.delegate = nil; old?.close()
        pendingCandidates = []; remoteSet = false
    }

    public func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        queue.async { [weak self] in self?.stateChanged(dataChannel) }
    }
    public func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
        let size = buffer.data.count, binary = buffer.isBinary
        incomingLock.lock()
        guard acceptingFrames, !overflow else { incomingLock.unlock(); return }
        // Bound queued delegate work even if the remote is malicious and ignores the receive window.
        let valid = size > 0 && size <= (binary ? Wire.chunk : 64 * 1024)
            && incomingBytes + size <= 5 * 1024 * 1024
            && (binary ? incomingBinary < Wire.window : incomingControl < 64)
        if !valid {
            overflow = true; incomingLock.unlock()
            queue.async { [weak self] in self?.failure("Peer exceeded the bounded receive window.") }
            return
        }
        incomingBytes += size
        if binary { incomingBinary += 1 } else { incomingControl += 1 }
        incomingLock.unlock()
        let frame: Frame = binary ? .binary(buffer.data) : .control(buffer.data)
        queue.async { [weak self] in
            guard let self else { return }
            // Release mailbox credit before processing can generate a new ACK.
            self.incomingLock.lock()
            self.incomingBytes -= size
            if binary { self.incomingBinary -= 1 } else { self.incomingControl -= 1 }
            self.incomingLock.unlock()
            guard self.channel === dataChannel, !self.failed else { return }
            // Some versions deliver message and open callbacks very close together.
            // Initialize the transfer engine before handing it the first frame.
            if !self.reportedOpen { self.stateChanged(dataChannel) }
            guard self.reportedOpen, !self.failed else { return }
            self.onFrame(frame)
        }
    }

    public func selectedPath(_ done: @escaping (String?) -> Void) {
        guard let pc else { done(nil); return }
        pc.statistics { [weak self] report in
            self?.queue.async { [weak self] in
                guard let self, self.pc === pc else { return }
                let stats = Array(report.statistics.values)
                let ids = stats.filter { $0.type == "transport" }.compactMap { $0.values["selectedCandidatePairId"] as? String }
                let pairs = ids.isEmpty ? stats.filter {
                    $0.type == "candidate-pair" && ($0.values["state"] as? String) == "succeeded" &&
                    (($0.values["nominated"] as? NSNumber)?.boolValue == true)
                } : stats.filter { $0.type == "candidate-pair" && ids.contains($0.id) }
                guard pairs.count == 1, let pair = pairs.first,
                      let localID = pair.values["localCandidateId"] as? String,
                      let remoteID = pair.values["remoteCandidateId"] as? String,
                      let local = report.statistics[localID]?.values["candidateType"] as? String,
                      let remote = report.statistics[remoteID]?.values["candidateType"] as? String else { done(nil); return }
                if local == "relay" || remote == "relay" { done("TURN relay") }
                else if ["host", "srflx", "prflx"].contains(local) && ["host", "srflx", "prflx"].contains(remote) { done("Direct connection") }
                else { done(nil) }
            }
        }
    }

    public func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
    public func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    public func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    public func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
    public func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
    public func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
    public func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        queue.async { [weak self] in
            guard let self, self.pc === peerConnection else { return }
            var payload: [String: Any] = ["candidate": candidate.sdp, "sdpMLineIndex": Int(candidate.sdpMLineIndex)]
            if let mid = candidate.sdpMid { payload["sdpMid"] = mid }
            self.onCandidate(payload)
        }
    }
    public func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {
        queue.async { [weak self] in
            guard let self, self.pc === peerConnection else { dataChannel.close(); return }
            self.attach(dataChannel)
        }
        // Install immediately; the serial queue has already received the attach
        // task, so subsequent data callbacks are ordered behind it.
        if dataChannel.label == "fileTransfer" { dataChannel.delegate = self }
    }
    public func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
        queue.async { [weak self] in
            guard let self, self.pc === peerConnection else { return }
            self.disconnectGeneration += 1
            if newState == .failed || newState == .closed { self.failure("ICE connectivity failed.") }
            else if newState == .disconnected {
                let generation = self.disconnectGeneration
                self.queue.asyncAfter(deadline: .now() + 5) { [weak self] in
                    guard let self, self.pc === peerConnection, generation == self.disconnectGeneration else { return }
                    self.failure("Network interrupted.")
                }
            }
        }
    }
}
