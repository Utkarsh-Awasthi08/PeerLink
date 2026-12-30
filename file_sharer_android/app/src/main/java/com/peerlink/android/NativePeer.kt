package com.peerlink.android

import android.content.Context
import com.google.gson.JsonObject
import com.peerlink.core.*
import org.webrtc.*
import java.nio.ByteBuffer
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/** libwebrtc data channel; no camera, microphone or browser involved. */
class NativePeer(
    context: Context, private val executor: ScheduledExecutorService, servers: List<IceServer>,
    private val onCandidate: (JsonObject) -> Unit, private val onDescription: (String, String) -> Unit,
    private val onOpen: (Int) -> Unit, private val onFrame: (Frame) -> Unit, private val onFailure: (String) -> Unit
) : PeerConnection.Observer {
    companion object {
        private var factory: PeerConnectionFactory? = null
        @Synchronized private fun getFactory(context: Context): PeerConnectionFactory {
            factory?.let { return it }
            PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context.applicationContext).createInitializationOptions())
            return PeerConnectionFactory.builder().createPeerConnectionFactory().also { factory = it }
        }
    }
    private var pc: PeerConnection? = null
    private var channel: DataChannel? = null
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
    val isOpen get() = !closed && channel?.state() == DataChannel.State.OPEN

    init {
        val config = PeerConnection.RTCConfiguration(servers.map {
            PeerConnection.IceServer.builder(it.urls).setUsername(it.username).setPassword(it.credential).createIceServer()
        }).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            iceTransportsType = PeerConnection.IceTransportsType.ALL
        }
        pc = getFactory(context).createPeerConnection(config, this) ?: error("Could not create native WebRTC connection.")
    }
    private fun post(block: () -> Unit) {
        try { executor.execute { if (!closed && !failed) block() } }
        catch (_: RejectedExecutionException) { /* session shut down */ }
    }
    private fun failure(message: String) {
        if (closed || failed) return
        failed = true; onFailure(message)
    }
    private fun observer(create: ((SessionDescription) -> Unit)? = null, set: (() -> Unit)? = null) = object : SdpObserver {
        override fun onCreateSuccess(sdp: SessionDescription) = post { create?.invoke(sdp) }
        override fun onSetSuccess() = post { set?.invoke() }
        override fun onCreateFailure(error: String) = post { failure("Could not create WebRTC description.") }
        override fun onSetFailure(error: String) = post { failure("Could not apply WebRTC description.") }
    }
    fun offer() {
        val connection = pc ?: return
        val dc = connection.createDataChannel("fileTransfer", DataChannel.Init().apply { ordered = true })
            ?: return failure("Cannot create file channel.")
        register(dc); attach(dc)
        connection.createOffer(observer(create = { setLocal(it, "offer") }), MediaConstraints())
    }
    fun answer(sdp: String) {
        setRemote(sdp, SessionDescription.Type.OFFER) {
            pc?.createAnswer(observer(create = { setLocal(it, "answer") }), MediaConstraints())
        }
    }
    fun acceptAnswer(sdp: String) = setRemote(sdp, SessionDescription.Type.ANSWER) {}
    private fun setLocal(sdp: SessionDescription, type: String) {
        pc?.setLocalDescription(observer(set = { onDescription(type, sdp.description) }), sdp)
    }
    private fun setRemote(sdp: String, type: SessionDescription.Type, done: () -> Unit) {
        if (sdp.toByteArray().size > 48 * 1024) return failure("Invalid peer description.")
        remoteSdp = sdp
        pc?.setRemoteDescription(observer(set = {
            remoteSet = true
            val pending = pendingCandidates.toList(); pendingCandidates.clear(); pending.forEach(::candidate)
            done()
        }), SessionDescription(type, sdp))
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
        pc?.addIceCandidate(IceCandidate(mid, index.toInt(), sdp))
    }
    private fun attach(dc: DataChannel) {
        if (closed || channel != null || dc.label() != "fileTransfer") {
            dc.unregisterObserver(); dc.close(); dc.dispose(); return
        }
        channel = dc; stateChanged(dc)
    }
    private fun stateChanged(dc: DataChannel) {
        if (channel !== dc || closed || failed) return
        when (dc.state()) {
            DataChannel.State.OPEN -> if (!opened) {
                val chunk = Wire.selectChunk(remoteSdp)
                if (chunk == 0) failure("Peer message size is too small.") else { opened = true; onOpen(chunk) }
            }
            DataChannel.State.CLOSING, DataChannel.State.CLOSED -> failure("Data channel interrupted.")
            else -> Unit
        }
    }
    private fun register(dc: DataChannel) {
        dc.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) = Unit
            override fun onStateChange() = post { stateChanged(dc) }
            override fun onMessage(buffer: DataChannel.Buffer) {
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
        if (dc.state() != DataChannel.State.OPEN) throw TransportInterrupted("Data channel closed.")
        val bytes = when (frame) { is Frame.Binary -> frame.bytes; is Frame.Control -> frame.bytes }
        if (dc.bufferedAmount() > 5 * 1024 * 1024 || !dc.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), frame is Frame.Binary))) {
            throw TransportInterrupted("WebRTC send queue unavailable.")
        }
    }
    fun path(done: (String?) -> Unit) {
        pc?.getStats { report -> post {
            val stats = report.statsMap
            val ids = stats.values.filter { it.type == "transport" }.mapNotNull { it.members["selectedCandidatePairId"] as? String }
            val pairs = if (ids.isNotEmpty()) ids.mapNotNull(stats::get) else stats.values.filter {
                it.type == "candidate-pair" && it.members["state"] == "succeeded" && it.members["nominated"] == true
            }
            val pair = pairs.singleOrNull()
            val local = stats[pair?.members?.get("localCandidateId") as? String]?.members?.get("candidateType")
            val remote = stats[pair?.members?.get("remoteCandidateId") as? String]?.members?.get("candidateType")
            done(if (local == "relay" || remote == "relay") "TURN relay" else if (local in listOf("host", "srflx", "prflx") && remote in listOf("host", "srflx", "prflx")) "Direct connection" else null)
        } }
    }
    fun close() {
        if (closed) return
        closed = true; synchronized(mailbox) { accepting = false }
        disconnectGeneration++
        val dc = channel; channel = null
        dc?.unregisterObserver(); dc?.close(); dc?.dispose()
        val old = pc; pc = null; old?.close(); old?.dispose()
        pendingCandidates.clear()
    }
    override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit
    override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
    override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) = Unit
    override fun onIceCandidatesRemoved(candidates: Array<IceCandidate>) = Unit
    override fun onAddStream(stream: MediaStream) = Unit
    override fun onRemoveStream(stream: MediaStream) = Unit
    override fun onRenegotiationNeeded() = Unit
    override fun onIceCandidate(c: IceCandidate) = post {
        onCandidate(JsonObject().apply { addProperty("candidate", c.sdp); addProperty("sdpMLineIndex", c.sdpMLineIndex); c.sdpMid?.let { addProperty("sdpMid", it) } })
    }
    override fun onDataChannel(dc: DataChannel) {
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
    override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) = post {
        val generation = ++disconnectGeneration
        when (state) {
            PeerConnection.IceConnectionState.FAILED, PeerConnection.IceConnectionState.CLOSED -> failure("ICE connection failed.")
            PeerConnection.IceConnectionState.DISCONNECTED -> executor.schedule({
                if (!closed && generation == disconnectGeneration) failure("Network interrupted.")
            }, 5, TimeUnit.SECONDS)
            else -> Unit
        }
    }
}
