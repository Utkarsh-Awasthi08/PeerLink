package com.peerlink.windows

import java.nio.file.Path
import com.google.gson.*
import com.peerlink.core.*
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit

data class SessionState(
    val room: String? = null, val role: Role? = null, val confirmed: Boolean = false,
    val status: String = "Choose Send or Receive.", val connected: Boolean = false, val busy: Boolean = false,
    val retry: Boolean = false, val paused: Boolean = false, val resuming: Boolean = false, val files: List<SharedFile> = emptyList(), val file: SharedFile? = null,
    val bytes: Long = 0, val speed: Double = 0.0, val eta: Double? = null, val path: String? = null,
    val verified: Set<String> = emptySet(), val saved: String? = null
) {
    val progress: Float get() = file?.let { if (it.size == 0L) (if (it.id in verified) 1f else 0f) else (bytes.toDouble() / it.size).toFloat().coerceIn(0f, 1f) } ?: 0f
}

/** Serial worker owns the transfer independently of the desktop window. */
class PeerSession(private val publish: (SessionState) -> Unit) {
    private val queue = ScheduledThreadPoolExecutor(1).apply { removeOnCancelPolicy = true }
    private var state = SessionState()
    private var sources: List<Source> = emptyList()
    private var claim = ""; private var confirmed = false; private var attempt = 0
    private var generation = 0; private var peerGeneration = 0
    private var signal: Signaling? = null; private var peer: NativePeer? = null; private var engine: TransferEngine? = null
    private var partial: Destination? = null
    private var candidates = ArrayList<JsonObject>()
    private var retries = 0; private var retryAt: Long? = null; private var deadline: Long? = null
    private var nextHeartbeat = 0L; private var nextStats = 0L
    private var turnEnabled = false; private var turnRequest = 0
    private data class PendingTurn(val id: Int, val until: Long, val create: (List<IceServer>) -> Unit)
    private var pendingTurn: PendingTurn? = null
    private var intentional = false; private var endAction: (() -> Unit)? = null
    private var lastPublish = 0L
    private val rate = TransferRate(); private var rateStarted = false; private var initialProgress = false; private var ratePaused = false
    private val time get() = System.nanoTime() / 1_000_000
    @Volatile private var stopped = false
    init { scheduleTick(50) }
    private fun scheduleTick(delay: Long) {
        if (stopped) return
        queue.schedule({
            if (!stopped) {
                safe { tick() }
                // Resume-prefix hashing needs short ticks; idle rooms do not.
                scheduleTick(if (engine?.active == true) 20 else 250)
            }
        }, delay, TimeUnit.MILLISECONDS)
    }

    private fun safe(block: () -> Unit) {
        try { block() } catch (e: Exception) {
            terminal(e.message ?: "PeerLink operation failed.")
        }
    }
    private fun run(block: () -> Unit) { if (!stopped) queue.execute { if (!stopped) safe(block) } }
    private fun update(status: String? = null) {
        status?.let { state = state.copy(status = it) }
        lastPublish = time; publish(state)
    }
    private fun resetRate() { rate.reset(); rateStarted = false; state = state.copy(speed = 0.0, eta = null) }
    private fun sampleRate(): Boolean {
        val file = state.file ?: return false
        if (!state.busy || ratePaused || !rateStarted) return false
        val sample = rate.sample(time, state.bytes, file.size) ?: return false
        state = state.copy(speed = sample.speed, eta = sample.eta); return true
    }
    fun startSending(paths: List<Path>) = run {
        require(paths.isNotEmpty() && paths.size <= 2000) { "Choose at least one file (maximum 2,000)." }
        val list = paths.distinct().mapIndexed { i, path -> DesktopSource(path, i.toLong()) }
        val files = Wire.validate(list.map { it.file })
        reset(); sources = list; claim = Wire.id()
        state = SessionState(room = Wire.code(), role = Role.SENDER, status = "Creating a secure room…", files = files)
        connect()
    }
    fun addFiles(paths: List<Path>) = run {
        val e = engine ?: return@run
        if (state.role != Role.SENDER || !state.connected || e.active) { update("Wait until the current transfer finishes."); return@run }
        try {
            val additions = paths.distinct().filterNot { path -> sources.any { it is DesktopSource && it.path == path } }.mapIndexed { i, path -> DesktopSource(path, (sources.size + i).toLong()) }
            if (additions.isNotEmpty()) {
                e.addSources(additions); sources = sources + additions
                state = state.copy(files = sources.map { it.file }); update("Files added to the room.")
            }
        } catch (ex: Exception) { update("Could not add files: ${ex.message.orEmpty()}") }
    }
    fun togglePause() = run {
        try { engine?.setPaused(!state.paused) } catch (e: Exception) { peerLost(e.message ?: "Connection interrupted.") }
    }
    fun startReceiving(input: String) = run {
        val code = input.trim().lowercase()
        require(Wire.validCode(code)) { "Enter the sender's 10-character invite code." }
        reset(); claim = Wire.id()
        state = SessionState(room = code, role = Role.RECEIVER, status = "Joining room…")
        connect()
    }
    fun download(id: String, target: Path) = run {
        val e = engine ?: return@run
        if (!state.connected || e.active || state.role != Role.RECEIVER) return@run
        val file = state.files.firstOrNull { it.id == id } ?: return@run
        var dest: Destination? = null
        try {
            partial?.discard(); partial = null
            dest = DesktopDestination(file, target)
            e.request(dest)
        } catch (ex: Exception) { dest?.discard(); update("Cannot start download. Check free storage and file access. ${ex.message.orEmpty()}") }
    }
    fun cancel() = run {
        partial?.discard(); partial = null; engine?.cancel()
        if (engine == null) { state = state.copy(file = null, bytes = 0, resuming = false); update("Partial download cancelled.") }
        refreshBusy()
    }
    fun retry() = run {
        if (state.room != null && !intentional) { retries = 0; retryAt = null; state = state.copy(retry = false); connect() }
    }
    fun disconnect(kick: Boolean = false) = run {
        if (endAction != null) return@run
        val keep = kick && state.role == Role.SENDER
        intentional = true; deadline = null; retryAt = null
        state = state.copy(connected = false, retry = false); update("Closing the session…")
        endAction = {
            val old = sources
            reset(); state = SessionState(status = "Session closed.")
            if (keep) {
                sources = old; claim = Wire.id()
                state = SessionState(room = Wire.code(), role = Role.SENDER, status = "Creating a new invite…", files = old.map { it.file })
                connect()
            } else update()
        }
        if (state.role == Role.SENDER) signal?.send("kick_receiver")
        val e = engine
        if (e != null && peer?.isOpen == true) e.endSession(if (kick) "kick" else "disconnect") else finishEnd()
    }
    private fun finishEnd() { val action = endAction; endAction = null; action?.invoke() }
    private fun reset() {
        generation++; retryAt = null; deadline = null; pendingTurn = null; endAction = null
        signal?.close(); signal = null; clearPeer(false)
        claim = ""; attempt = 0; confirmed = false; retries = 0; intentional = false
        sources = emptyList(); candidates.clear(); turnEnabled = false
    }
    fun stop(onStopped: () -> Unit = {}) {
        if (stopped) return
        stopped = true
        queue.execute {
            try { reset(); NativePeer.shutdownFactory() }
            finally { queue.shutdownNow(); onStopped() }
        }
    }
    private fun terminal(message: String) { reset(); state = SessionState(status = message); update() }
    private fun connect() {
        val room = state.room ?: return; val role = state.role ?: return
        if (intentional) return
        val gen = ++generation; signal?.close(); signal = null
        // Signaling outages must not destroy an already-open data channel.
        if (peer?.isOpen != true) clearPeer(true)
        pendingTurn = null; turnEnabled = false; deadline = time + 20_000; retryAt = null
        state = state.copy(retry = false)
        if (!state.connected) update("Connecting to signaling server…")
        attempt++
        val client = Signaling(queue, room, role,
            onOpen = {
                if (generation == gen && !intentional) {
                    nextHeartbeat = time + 30_000
                    if (signal?.send("join", JsonObject().apply { addProperty("reconnectToken", claim); addProperty("attempt", attempt); addProperty("resume", confirmed) }) != true)
                        signalLost("Could not claim room.")
                }
            },
            onMessage = { if (generation == gen && !intentional) safe { handle(it) } },
            onClose = { if (generation == gen && !intentional) signalLost(it) })
        signal = client; client.open()
    }
    private fun signalLost(reason: String) {
        signal?.close(); signal = null; pendingTurn = null; deadline = null
        if (state.connected && state.role == Role.RECEIVER) return
        scheduleRetry(reason)
    }
    private fun scheduleRetry(reason: String) {
        if (intentional || retryAt != null) return
        val delays = listOf(1000L, 2000L, 4000L, 8000L)
        if (retries >= delays.size) {
            if (!state.connected) { state = state.copy(retry = true); update("$reason Retry the same invite or ask the sender for a new one.") }
            return
        }
        retryAt = time + delays[retries++]
        if (!state.connected) update("Connection interrupted. Reconnecting ($retries/4)…")
    }
    private fun handle(m: JsonObject) {
        val type = m.string("type"); val payload = m.get("payload")
        when (type) {
            "room_created", "room_joined" -> {
                confirmed = true; state = state.copy(confirmed = true)
                turnEnabled = runCatching { payload.asJsonObject.bool("turnEnabled") }.getOrDefault(false)
                if (type == "room_created") {
                    retries = 0; deadline = null
                    if (!state.connected) update("Room ready. Share the invite code with the receiver.")
                } else {
                    deadline = time + 30_000
                    if (!state.connected) update("Establishing encrypted connection…")
                }
            }
            "join" -> if (state.role == Role.SENDER) negotiation(null)
            "offer" -> if (state.role == Role.RECEIVER) negotiation(payload.asJsonObject.string("sdp"))
            "answer" -> if (state.role == Role.SENDER) peer?.acceptAnswer(payload.asJsonObject.string("sdp")) else Unit
            "ice-candidate" -> {
                val p = payload.asJsonObject; val current = peer
                if (current != null) current.candidate(p) else if (candidates.size < 100) candidates.add(p)
            }
            "turn_response" -> {
                val p = pendingTurn ?: return
                val obj = payload.asJsonObject
                if (m.string("role") == state.role?.wire && obj.number("requestId") == p.id.toLong()) {
                    pendingTurn = null; p.create(IceServer.parse(obj.get("iceServers")))
                }
            }
            "kicked", "resume_rejected" -> terminal("This sharing session was ended or replaced. Ask the sender for a new invite.")
            "room_not_found", "room_full" -> signalLost(if (type == "room_full") "Room already has a receiver." else "Room not found.")
            "code_taken" -> {
                if (state.role == Role.SENDER && !confirmed) {
                    state = state.copy(room = Wire.code(), confirmed = false); claim = Wire.id(); attempt = 0
                }
                signalLost("Invite is already in use.")
            }
        }
    }
    private fun negotiation(offer: String?) {
        val early = if (peer == null) candidates.toList() else emptyList()
        clearPeer(true); candidates.addAll(early)
        update("Establishing encrypted connection…"); deadline = time + 30_000
        val gen = peerGeneration
        val create: (List<IceServer>) -> Unit = create@{ turn ->
            if (peerGeneration != gen || intentional) return@create
            try {
                val native = NativePeer(queue, IceServer.stun + turn,
                    onCandidate = { if (peerGeneration == gen) signal?.send("ice-candidate", it) },
                    onDescription = { type, sdp ->
                        if (peerGeneration == gen && signal?.send(type, JsonObject().apply { addProperty("type", type); addProperty("sdp", sdp) }) != true)
                            peerLost("Could not relay connection description.")
                    },
                    onOpen = { if (peerGeneration == gen) openChannel(it) },
                    onFrame = { if (peerGeneration == gen) { engine?.input(it); refreshBusy() } },
                    onFailure = { if (peerGeneration == gen) peerLost(it) })
                peer = native; val pending = candidates.toList(); candidates.clear(); pending.forEach(native::candidate)
                if (offer == null) native.offer() else native.answer(offer)
                deadline = time + 30_000
            } catch (e: LinkageError) { terminal("Native WebRTC could not load. Install the correct PeerLink build for this processor.") } catch (e: Exception) { peerLost(e.message ?: "WebRTC unavailable.") }
        }
        turnRequest++
        if (turnEnabled && signal?.send("turn_request", JsonPrimitive(turnRequest)) == true)
            pendingTurn = PendingTurn(turnRequest, time + 6000, create)
        else create(emptyList())
    }
    private fun openChannel(chunk: Int) {
        val role = state.role ?: return
        if (engine != null) return
        val gen = peerGeneration
        try {
            val e = TransferEngine(role, sources, chunk, send = {
                if (peerGeneration != gen) throw TransportInterrupted("Peer disconnected.")
                val p = peer ?: throw TransportInterrupted("Peer disconnected.")
                p.send(it)
            }, event = { if (peerGeneration == gen) transferEvent(it) })
            engine = e; deadline = null; retries = 0; retryAt = null
            state = state.copy(connected = true, retry = false, path = null)
            nextStats = time; update("Peer connected. Ready to transfer.")
            if (role == Role.SENDER) e.announce()
        } catch (ex: Exception) { peerLost(ex.message ?: "Cannot open transfer channel.") }
    }
    private fun transferEvent(event: TransferEvent) {
        when (event) {
            is TransferEvent.Manifest -> {
                state = state.copy(files = event.files); update(if (event.files.isEmpty()) "No shared files." else "Choose a file to download.")
                partial?.let { d ->
                    partial = null; state = state.copy(resuming = false)
                    if (d.file in event.files && engine != null) {
                        try { engine!!.request(d); update("Resuming from the last verified checkpoint…") }
                        catch (e: Exception) { d.discard(); update("Could not resume. Request the file again.") }
                    } else { d.discard(); update("Shared files changed. Request the file again.") }
                }
            }
            is TransferEvent.Started -> {
                state = state.copy(file = event.file, bytes = 0, busy = true, paused = false, resuming = false, verified = state.verified - event.file.id, saved = null)
                resetRate(); initialProgress = true; ratePaused = false
                update(if (state.role == Role.SENDER) "Sending file…" else "Receiving file…")
            }
            is TransferEvent.Progress -> {
                state = state.copy(file = event.file, bytes = event.bytes)
                if (initialProgress) initialProgress = false else if (!ratePaused) { rateStarted = true; sampleRate() }
                if (time - lastPublish >= 100) update()
            }
            is TransferEvent.Completed -> {
                state = state.copy(file = event.file, bytes = event.file.size, paused = false, verified = state.verified + event.file.id, saved = event.saved, busy = false)
                resetRate(); update(if (event.saved == null) "File sent and verified by receiver." else "File verified and saved.")
            }
            TransferEvent.Cancelled -> {
                resetRate(); partial?.discard(); partial = null; state = state.copy(file = null, bytes = 0, paused = false)
                update("Transfer cancelled. You can request a file again.")
            }
            is TransferEvent.Paused -> {
                state = state.copy(paused = event.paused); ratePaused = event.paused; resetRate(); update(if (event.paused) "Transfer paused." else if (state.role == Role.SENDER) "Sending file…" else "Receiving file…")
            }
            is TransferEvent.Failed -> {
                if (intentional) finishEnd() else if (event.recoverable) peerLost(event.message) else {
                    clearPeer(false); deadline = null; retryAt = null
                    state = state.copy(retry = true); update("Transfer failed: ${event.message} Retry the connection.")
                }
            }
            is TransferEvent.PeerEnded -> if (intentional) finishEnd() else terminal(if (event.reason == "kick") "The sender ended this invite." else "Peer deliberately disconnected.")
            TransferEvent.EndAcknowledged -> finishEnd()
        }
    }
    private fun clearPeer(preserve: Boolean) {
        peerGeneration++; pendingTurn = null
        engine?.detach(preserve)?.let { partial?.discard(); partial = it }
        engine = null; peer?.close(); peer = null; candidates.clear()
        if (!preserve) { partial?.discard(); partial = null }
        state = state.copy(connected = false, busy = false, paused = false, path = null, resuming = partial != null, bytes = partial?.checkpointOffset ?: state.bytes); resetRate()
    }
    private fun peerLost(reason: String) {
        if (intentional) { finishEnd(); return }
        signal?.send("negotiation_failed")
        clearPeer(true); deadline = null
        if (state.role == Role.SENDER && signal?.isOpen == true && confirmed)
            update("Receiver connection interrupted. Waiting for the receiver to reconnect using this invite.")
        else { signal?.close(); signal = null; scheduleRetry(reason) }
    }
    private fun refreshBusy() {
        val busy = engine?.active == true
        if (busy != state.busy) { state = state.copy(busy = busy); update() }
    }
    private fun tick() {
        engine?.tick(); refreshBusy()
        if (sampleRate()) update()
        if (retryAt?.let { time >= it } == true) { retryAt = null; connect() }
        pendingTurn?.let { if (time >= it.until) { pendingTurn = null; it.create(emptyList()) } }
        if (deadline?.let { time >= it } == true) {
            deadline = null
            if (state.connected) signalLost("Signaling timed out.")
            else if (peer != null || (confirmed && state.role == Role.RECEIVER)) peerLost("Connection negotiation timed out.")
            else signalLost("Signaling timed out.")
        }
        if (signal?.isOpen == true && time >= nextHeartbeat) {
            nextHeartbeat = time + 30_000
            if (signal?.send("heartbeat") != true) signalLost("Signaling heartbeat failed.")
        }
        if (state.connected && time >= nextStats) {
            nextStats = time + 5000; val gen = peerGeneration
            peer?.path { if (peerGeneration == gen && state.path != it) { state = state.copy(path = it); update() } }
        }
    }
}
