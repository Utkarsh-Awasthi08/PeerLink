package com.peerlink.windows

import com.google.gson.JsonObject
import com.peerlink.core.*
import dev.onvoid.webrtc.*
import dev.onvoid.webrtc.media.audio.HeadlessAudioDeviceModule
import java.nio.ByteBuffer
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/** libwebrtc data channel; no camera, microphone or browser involved. */
class NativePeer(
    private val executor: ScheduledExecutorService, servers: List<IceServer>,
    private val onCandidate: (JsonObject) -> Unit, private val onDescription: (String, String) -> Unit,
    private val onOpen: (Int) -> Unit, private val onFrame: (Frame) -> Unit, private val onFailure: (String) -> Unit
) : PeerConnectionObserver {
    companion object {
        private var factory: PeerConnectionFactory? = null
        @Synchronized private fun getFactory(): PeerConnectionFactory {
            factory?.let { return it }
            return PeerConnectionFactory(HeadlessAudioDeviceModule()).also { factory = it }
        }
        @Synchronized fun shutdownFactory() { factory?.dispose(); factory = null }
    }
    private var pc: RTCPeerConnection? = null
    private var channel: RTCDataChannel? = null
    private var remoteSet = false
    private var remoteSdp: String? = null
    private var opened = false
    private var closed = false
    private var failed = false
    private var disconnectGeneration = 0
    private val pendingCandidates = ArrayList<JsonObject>()
    private val mailbox = Any()
    private var inboundBytes = 0
    private var inboundBinary = 0
    private var inboundControl = 0
    private var accepting = true
    val isOpen get() = !closed && channel?.state == RTCDataChannelState.OPEN

    init {
        val config = RTCConfiguration().apply {
            iceServers = servers.map { server -> RTCIceServer().apply {
                urls = server.urls; username = server.username; password = server.credential
            } }
            iceTransportPolicy = RTCIceTransportPolicy.ALL
        }
        pc = getFactory().createPeerConnection(config, this) ?: error("Could not create native WebRTC connection.")
    }

    private fun post(block: () -> Unit) {
        try { executor.execute { if (!closed && !failed) block() } }
        catch (_: RejectedExecutionException) { /* session shut down */ }
    }
    private fun failure(message: String) {
        if (closed || failed) return
        failed = true; onFailure(message)
    }
    private fun createObserver(done: (RTCSessionDescription) -> Unit) = object : CreateSessionDescriptionObserver {
        override fun onSuccess(sdp: RTCSessionDescription) = post { done(sdp) }
        override fun onFailure(error: String) = post { failure("Could not create WebRTC description.") }
    }
    private fun setObserver(done: () -> Unit) = object : SetSessionDescriptionObserver {
        override fun onSuccess() = post { done() }
        override fun onFailure(error: String) = post { failure("Could not apply WebRTC description.") }
    }
    fun offer() {
        val connection = pc ?: return
        val dc = connection.createDataChannel("fileTransfer", RTCDataChannelInit().apply { ordered = true })
            ?: return failure("Cannot create file channel.")
        register(dc); attach(dc)
        connection.createOffer(RTCOfferOptions(), createObserver { setLocal(it, "offer") })
    }
    fun answer(sdp: String) {
        setRemote(sdp, RTCSdpType.OFFER) {
            pc?.createAnswer(RTCAnswerOptions(), createObserver { setLocal(it, "answer") })
        }
    }
    fun acceptAnswer(sdp: String) = setRemote(sdp, RTCSdpType.ANSWER) {}
    private fun setLocal(sdp: RTCSessionDescription, type: String) {
        pc?.setLocalDescription(sdp, setObserver { onDescription(type, sdp.sdp) })
    }
    private fun setRemote(sdp: String, type: RTCSdpType, done: () -> Unit) {
        if (sdp.toByteArray().size > 48 * 1024) return failure("Invalid peer description.")
        remoteSdp = sdp
        pc?.setRemoteDescription(RTCSessionDescription(type, sdp), setObserver {
            remoteSet = true
            val pending = pendingCandidates.toList(); pendingCandidates.clear(); pending.forEach(::candidate)
            done()
        })
    }
    fun candidate(payload: JsonObject) {
        val sdp = runCatching { payload.string("candidate") }.getOrNull() ?: return
        if (sdp.isEmpty() || sdp.length > 4096) return
        val index = runCatching { payload.number("sdpMLineIndex") }.getOrDefault(0)
        if (index !in 0..65535) return
        val mid = runCatching { payload.optionalString("sdpMid") }.getOrNull()
        val frag = runCatching { payload.optionalString("usernameFragment") }.getOrNull()
        if (!remoteSet) {
            if (pendingCandidates.size < 100) pendingCandidates.add(payload) else failure("Too many ICE candidates.")
            return
        }
        if (frag != null && remoteSdp?.lineSequence()?.none { it.trimEnd() == "a=ice-ufrag:$frag" } == true) return
        pc?.addIceCandidate(RTCIceCandidate(mid ?: "0", index.toInt(), sdp))
    }
    private fun attach(dc: RTCDataChannel) {
        if (closed || channel != null || dc.label != "fileTransfer") {
            dc.unregisterObserver(); dc.close(); dc.dispose(); return
        }
        channel = dc; stateChanged(dc)
    }
    private fun stateChanged(dc: RTCDataChannel) {
        if (channel !== dc || closed || failed) return
        when (dc.state) {
            RTCDataChannelState.OPEN -> if (!opened) {
                val chunk = Wire.selectChunk(remoteSdp)
                if (chunk == 0) failure("Peer message size is too small.") else { opened = true; onOpen(chunk) }
            }
            RTCDataChannelState.CLOSING, RTCDataChannelState.CLOSED -> failure("Data channel interrupted.")
            else -> Unit
        }
    }
    private fun register(dc: RTCDataChannel) {
        dc.registerObserver(object : RTCDataChannelObserver {
            override fun onBufferedAmountChange(previousAmount: Long) = Unit
            override fun onStateChange() = post { stateChanged(dc) }
            override fun onMessage(buffer: RTCDataChannelBuffer) {
                val size = buffer.data.remaining(); val binary = buffer.binary
                synchronized(mailbox) {
                    if (!accepting) return
                    if (size !in 1..(if (binary) Wire.CHUNK else 65_536) ||
                        inboundBytes + size > 5 * 1024 * 1024 ||
                        (if (binary) inboundBinary >= Wire.WINDOW else inboundControl >= 64)) {
                        accepting = false; post { failure("Peer exceeded bounded receive window.") }; return
                    }
                    inboundBytes += size
                    if (binary) inboundBinary++ else inboundControl++
                }
                // Native buffer belongs to the callback; copy exactly once before returning.
                val bytes = ByteArray(size); buffer.data.get(bytes)
                post {
                    synchronized(mailbox) {
                        inboundBytes -= size
                        if (binary) inboundBinary-- else inboundControl--
                    }
                    if (channel !== dc) return@post
                    if (!opened) stateChanged(dc)
                    if (opened && !failed) onFrame(if (binary) Frame.Binary(bytes) else Frame.Control(bytes))
                }
            }
        })
    }
    fun send(frame: Frame) {
        val dc = channel ?: throw TransportInterrupted("Peer disconnected.")
        if (dc.state != RTCDataChannelState.OPEN) throw TransportInterrupted("Data channel closed.")
        val bytes = when (frame) { is Frame.Binary -> frame.bytes; is Frame.Control -> frame.bytes }
        if (dc.bufferedAmount > 5 * 1024 * 1024) throw TransportInterrupted("WebRTC send queue unavailable.")
        try { dc.send(RTCDataChannelBuffer(ByteBuffer.wrap(bytes), frame is Frame.Binary)) }
        catch (_: Exception) { throw TransportInterrupted("WebRTC send queue unavailable.") }
    }
    fun path(done: (String?) -> Unit) {
        pc?.getStats { report -> post {
            val stats = report.stats
            val ids = stats.values.filter { it.type == RTCStatsType.TRANSPORT }.mapNotNull { it.attributes["selectedCandidatePairId"] as? String }
            val pairs = if (ids.isNotEmpty()) ids.mapNotNull(stats::get) else stats.values.filter {
                it.type == RTCStatsType.CANDIDATE_PAIR && it.attributes["state"] == "succeeded" && it.attributes["nominated"] == true
            }
            val pair = pairs.singleOrNull()
            val local = stats[pair?.attributes?.get("localCandidateId") as? String]?.attributes?.get("candidateType")
            val remote = stats[pair?.attributes?.get("remoteCandidateId") as? String]?.attributes?.get("candidateType")
            done(if (local == "relay" || remote == "relay") "TURN relay" else if (local in listOf("host", "srflx", "prflx") && remote in listOf("host", "srflx", "prflx")) "Direct connection" else null)
        } }
    }
    fun close() {
        if (closed) return
        closed = true; synchronized(mailbox) { accepting = false }
        disconnectGeneration++
        val dc = channel; channel = null
        dc?.unregisterObserver(); dc?.close(); dc?.dispose()
        val old = pc; pc = null; old?.close()
        pendingCandidates.clear()
    }
    override fun onIceCandidate(c: RTCIceCandidate) = post {
        onCandidate(JsonObject().apply { addProperty("candidate", c.sdp); addProperty("sdpMLineIndex", c.sdpMLineIndex); c.sdpMid?.let { addProperty("sdpMid", it) } })
    }
    override fun onDataChannel(dc: RTCDataChannel) {
        // Queue attach ahead of observer frames; registration is immediate to avoid losing manifest.
        synchronized(mailbox) {
            if (!accepting) { dc.close(); return }
            try {
                executor.execute {
                    // Wait for registration to finish before accessing or disposing the native channel.
                    synchronized(mailbox) { }
                    if (closed || failed) { dc.unregisterObserver(); dc.close(); dc.dispose() } else attach(dc)
                }
                register(dc)
            } catch (_: RejectedExecutionException) { dc.close() }
        }
    }
    override fun onIceConnectionChange(state: RTCIceConnectionState) = post {
        val generation = ++disconnectGeneration
        when (state) {
            RTCIceConnectionState.FAILED, RTCIceConnectionState.CLOSED -> failure("ICE connection failed.")
            RTCIceConnectionState.DISCONNECTED -> executor.schedule({
                if (!closed && generation == disconnectGeneration) failure("Network interrupted.")
            }, 5, TimeUnit.SECONDS)
            else -> Unit
        }
    }
}
