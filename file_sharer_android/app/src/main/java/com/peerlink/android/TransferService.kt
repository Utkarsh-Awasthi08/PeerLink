package com.peerlink.android

import android.app.*
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

object SessionStore {
    private val mutable = MutableStateFlow(SessionState())
    val state = mutable.asStateFlow()
    internal fun publish(state: SessionState) { mutable.value = state }
}

/** A user-started dataSync service continues running without an active Activity. */
class TransferService : Service() {
    companion object {
        const val ADD = "add"; const val PAUSE = "pause"; const val SEND = "send"; const val RECEIVE = "receive"; const val DOWNLOAD = "download"
        const val CANCEL = "cancel"; const val RETRY = "retry"; const val DISCONNECT = "disconnect"; const val KICK = "kick"
        private const val CHANNEL = "peerlink_transfers"
        private const val NOTICE = 101
        fun command(context: Context, action: String, value: String? = null, files: List<Uri> = emptyList()) {
            val intent = Intent(context, TransferService::class.java).setAction(action)
            value?.let { intent.putExtra("value", it) }
            if (files.isNotEmpty()) intent.putParcelableArrayListExtra("files", ArrayList(files))
            try {
                if (action == SEND || action == RECEIVE) context.startForegroundService(intent)
                else context.startService(intent)
            } catch (e: Exception) {
                SessionStore.publish(SessionStore.state.value.copy(status = "Android could not start the transfer service. Open PeerLink and retry."))
            }
        }
    }
    private lateinit var session: PeerSession
    private val main = Handler(Looper.getMainLooper())
    private var wake: PowerManager.WakeLock? = null
    private var active = false
    private var terminal = false
    private var alive = true
    private var lastNotice = 0L
    private var lastBusy = false
    private val manager get() = getSystemService(NotificationManager::class.java)
    override fun onCreate() {
        super.onCreate()
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "PeerLink transfers", NotificationManager.IMPORTANCE_LOW).apply {
            description = "Ongoing file sharing and transfer controls"
        })
        session = PeerSession(applicationContext) { state ->
            main.post {
                if (!alive || terminal) return@post
                SessionStore.publish(state)
                if (state.busy && state.file != null) acquireWake() else releaseWake()
                if (state.room == null && active) {
                    active = false; terminal = true; stopForeground(STOP_FOREGROUND_REMOVE); stopSelf()
                } else if (active && (lastBusy != state.busy || SystemClock.elapsedRealtime() - lastNotice >= 500)) {
                    lastBusy = state.busy
                    lastNotice = SystemClock.elapsedRealtime()
                    runCatching { manager.notify(NOTICE, notification(state)) }
                }
            }
        }
    }
    @Suppress("DEPRECATION")
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action ?: run { stopSelf(); return START_NOT_STICKY }
        if (action == SEND || action == RECEIVE) {
            terminal = false
            try {
                startForeground(NOTICE, notification(SessionState(status = "Starting PeerLink…")), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
                active = true
            } catch (_: Exception) {
                terminal = true; SessionStore.publish(SessionState(status = "Android blocked background service startup. Open the app and retry."))
                stopSelf(); return START_NOT_STICKY
            }
        } else if (!active) { stopSelf(); return START_NOT_STICKY }
        when (action) {
            ADD -> session.addFiles(intent.getParcelableArrayListExtra<Uri>("files") ?: emptyList())
            PAUSE -> session.togglePause()
            SEND -> session.startSending(intent.getParcelableArrayListExtra<Uri>("files") ?: emptyList())
            RECEIVE -> session.startReceiving(intent.getStringExtra("value").orEmpty())
            DOWNLOAD -> session.download(intent.getStringExtra("value").orEmpty())
            CANCEL -> session.cancel()
            RETRY -> session.retry()
            DISCONNECT -> session.disconnect()
            KICK -> session.disconnect(kick = true)
        }
        return START_NOT_STICKY
    }
    private fun acquireWake() {
        if (wake?.isHeld == true) return
        wake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PeerLink:ActiveTransfer").apply {
            setReferenceCounted(false); acquire(6L * 60 * 60 * 1000)
        }
    }
    private fun releaseWake() { wake?.let { if (it.isHeld) it.release() }; wake = null }
    private fun notification(state: SessionState): Notification {
        val open = PendingIntent.getActivity(this, 1, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        fun command(action: String, id: Int) = PendingIntent.getService(this, id, Intent(this, TransferService::class.java).setAction(action), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_transfer).setContentTitle("PeerLink")
            .setContentText(if (state.busy) "Transferring file · ${(state.progress * 100).toInt()}%" else "Sharing session active")
            .setContentIntent(open).setOngoing(true).setOnlyAlertOnce(true).setVisibility(Notification.VISIBILITY_PRIVATE)
            .setCategory(Notification.CATEGORY_PROGRESS)
            .apply {
                if (state.busy) { setProgress(100, (state.progress * 100).toInt(), false); addAction(Notification.Action.Builder(null, "Cancel transfer", command(CANCEL, 2)).build()) }
                addAction(Notification.Action.Builder(null, "Disconnect", command(DISCONNECT, 3)).build())
            }.build()
    }
    override fun onTimeout(startId: Int, fgsType: Int) {
        // Android 15 limits background dataSync service runtime. Stop promptly instead of crashing.
        terminal = true; releaseWake(); SessionStore.publish(SessionState(status = "Android paused background sharing after its time limit. Open PeerLink to start a new session."))
        session.stop(); stopForeground(STOP_FOREGROUND_REMOVE); stopSelf()
    }
    override fun onDestroy() {
        alive = false; releaseWake(); session.stop()
        if (!terminal && SessionStore.state.value.room != null) SessionStore.publish(SessionState(status = "Sharing service stopped. Start a new session."))
        stopForeground(STOP_FOREGROUND_REMOVE); super.onDestroy()
    }
    override fun onBind(intent: Intent?): IBinder? = null
}
