package com.peerlink.android

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.ClipEntry
import android.content.ClipData
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.peerlink.core.Role
import com.peerlink.core.Wire
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.launch
import java.util.Locale

private val Blue = Color(0xFF2457DB)
private val Navy = Color(0xFF15336D)
private val Scheme = lightColorScheme(primary = Blue, onPrimary = Color.White, primaryContainer = Color(0xFFE1E9FF),
    onPrimaryContainer = Navy, background = Color(0xFFF2F5FC), surface = Color.White, surfaceVariant = Color(0xFFE8EDF7), onSurface = Color(0xFF17233D))

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent { MaterialTheme(colorScheme = Scheme) { PeerLinkScreen() } }
    }
}
private fun sizeText(size: Long): String = when {
    size >= 1_000_000_000 -> String.format(Locale.US, "%.2f GB", size / 1e9)
    size >= 1_000_000 -> String.format(Locale.US, "%.1f MB", size / 1e6)
    size >= 1000 -> String.format(Locale.US, "%.1f KB", size / 1e3)
    else -> "$size B"
}
private fun etaText(seconds: Double?): String = seconds?.let {
    val n = it.toLong().coerceAtLeast(0)
    if (n >= 60) "${n / 60}m ${n % 60}s remaining" else "${n}s remaining"
} ?: "Estimating time…"

@Composable
private fun PeerLinkScreen() {
    val context = LocalContext.current
    val state by SessionStore.state.collectAsStateWithLifecycle()
    var mode by rememberSaveable { mutableStateOf("send") }
    var code by rememberSaveable { mutableStateOf("") }
    var selected by rememberSaveable { mutableStateOf(arrayListOf<String>()) }
    var localError by rememberSaveable { mutableStateOf("") }
    var starting by rememberSaveable { mutableStateOf(false) }
    var folderLoading by remember { mutableStateOf(false) }
    var addFolderToRoom by rememberSaveable { mutableStateOf(false) }
    var names by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    val chooser = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        val added = uris.map { uri ->
            // A system document grant survives activity recreation. Persist where the provider supports it.
            runCatching { context.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) }
            uri.toString()
        }
        selected = ArrayList((selected + added).distinct()); localError = ""
    }
    val addChooser = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        uris.forEach { uri -> runCatching { context.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) } }
        if (uris.isNotEmpty()) TransferService.command(context, TransferService.ADD, files = uris)
    }
    val folderChooser = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { root ->
        if (root != null) {
            val connected = addFolderToRoom
            val room = state.room
            folderLoading = true; localError = ""
            scope.launch {
                try {
                    context.contentResolver.takePersistableUriPermission(root, Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    val files = withContext(Dispatchers.IO) { folderFiles(context.contentResolver, root) }
                    require(files.isNotEmpty()) { "No files found in this folder." }
                    if (connected) {
                        require(state.room == room && state.connected && !state.busy) { "Wait until the current transfer finishes." }
                        TransferService.command(context, TransferService.ADD, files = files)
                    } else if (state.room == null) {
                        val all = (selected + files.map(Uri::toString)).distinct()
                        require(all.size <= 2000 && all.sumOf { it.length * 2 } <= 256_000) { "Choose fewer files (maximum 2,000)." }
                        selected = ArrayList(all)
                    }
                } catch (e: kotlinx.coroutines.CancellationException) { throw e }
                catch (e: Exception) { localError = e.message ?: "Cannot read folder. Check file access." }
                finally { folderLoading = false }
            }
        }
    }
    LaunchedEffect(selected) {
        names = withContext(Dispatchers.IO) {
            selected.associateWith { value ->
                runCatching {
                    context.contentResolver.query(Uri.parse(value), arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
                        if (it.moveToFirst()) it.getString(0) else null
                    }
                }.getOrNull() ?: "Selected file"
            }
        }
    }
    val notices = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { }
    fun start() {
        if (starting || folderLoading) return
        if (mode == "send" && selected.isEmpty()) { localError = "Select at least one file."; return }
        if (mode == "receive" && !Wire.validCode(code.trim().lowercase())) { localError = "Enter a valid 10-character invite."; return }
        starting = true; localError = ""
        if (mode == "send") TransferService.command(context, TransferService.SEND, files = selected.map(Uri::parse))
        else TransferService.command(context, TransferService.RECEIVE, code.trim().lowercase())
        if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
            notices.launch(Manifest.permission.POST_NOTIFICATIONS)
    }
    // Service startup failure can leave the same room-null status; allow another attempt after a bounded interval.
    LaunchedEffect(state.room, state.status, starting) {
        if (state.room != null) starting = false
        else if (starting) { kotlinx.coroutines.delay(1500); starting = false }
    }

    Scaffold(containerColor = Scheme.background) { insets ->
        Column(Modifier.fillMaxSize().padding(insets).verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 18.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Image(painterResource(R.drawable.ic_peerlink), contentDescription = null, modifier = Modifier.size(46.dp))
                Column { Text("PeerLink", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold, color = Navy)
                    Text("Share without boundaries", style = MaterialTheme.typography.bodySmall, color = Navy) }
            }
            if (state.room == null) {
                Text("Share files securely", style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(selected = mode == "send", onClick = { mode = "send"; localError = "" }, label = { Text("Send files") }, modifier = Modifier.weight(1f))
                    FilterChip(selected = mode == "receive", onClick = { mode = "receive"; localError = "" }, label = { Text("Receive files") }, modifier = Modifier.weight(1f))
                }
                Card(colors = CardDefaults.cardColors(containerColor = Color.White)) {
                    Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                        if (mode == "send") {
                            Text("Files to share", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
                            OutlinedButton(onClick = { chooser.launch(arrayOf("*/*")) }, modifier = Modifier.fillMaxWidth(), enabled = !starting && !folderLoading) { Text("Choose files") }
                            OutlinedButton(onClick = { addFolderToRoom = false; folderChooser.launch(null) }, modifier = Modifier.fillMaxWidth(), enabled = !starting && !folderLoading) { Text("Select folder") }
                            if (folderLoading) Text("Reading folder…")
                            selected.forEach { value ->
                                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                    Text(names[value] ?: "Selected file", modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                                    IconButton(onClick = {
                                        selected = ArrayList(selected.filterNot { it == value })
                                        runCatching { context.contentResolver.releasePersistableUriPermission(Uri.parse(value), Intent.FLAG_GRANT_READ_URI_PERMISSION) }
                                    }, enabled = !starting, modifier = Modifier.semantics { contentDescription = "Remove ${names[value] ?: "file"}" }) {
                                        Text("×", style = MaterialTheme.typography.headlineSmall, color = MaterialTheme.colorScheme.error)
                                    }
                                }
                            }
                            Button(onClick = ::start, enabled = selected.isNotEmpty() && !starting && !folderLoading, modifier = Modifier.fillMaxWidth()) { Text(if (starting) "Starting…" else "Create invite") }
                        } else {
                            Text("Join a sharing session", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
                            OutlinedTextField(value = code, onValueChange = { code = it.take(10).lowercase(); localError = "" },
                                label = { Text("10-character invite") }, singleLine = true, keyboardOptions = KeyboardOptions(imeAction = ImeAction.Go),
                                modifier = Modifier.fillMaxWidth(), enabled = !starting)
                            Button(onClick = ::start, enabled = !starting && code.length == 10, modifier = Modifier.fillMaxWidth()) { Text(if (starting) "Joining…" else "Join room") }
                        }
                        if (localError.isNotEmpty()) Text(localError, color = MaterialTheme.colorScheme.error, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                        if (state.status != "Choose Send or Receive.") Text(state.status, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                    }
                }
                Text("Files travel directly or through an encrypted TURN relay. No file contents are stored on the signaling server.", color = Navy, style = MaterialTheme.typography.bodySmall)
            } else {
                Card(colors = CardDefaults.cardColors(containerColor = Color.White)) {
                    Column(Modifier.fillMaxWidth().padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Text(if (state.role == Role.SENDER) "Sending files" else "Receiving files", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
                        if (state.role == Role.SENDER && !state.connected) {
                        Text("Invite code", style = MaterialTheme.typography.labelLarge)
                        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                            Text(if (state.confirmed) state.room.orEmpty() else "Creating…", color = Navy, style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
                            OutlinedButton(onClick = { scope.launch { clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("PeerLink invite", state.room.orEmpty()))) } }, enabled = state.confirmed) { Text("Copy") }
                        }
                        }
                        if (state.connected) Text(state.path ?: "Encrypted connection established", color = Color(0xFF186B42), fontWeight = FontWeight.Medium)
                        Text(state.status, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.bodyMedium)
                        if (state.retry) Button(onClick = { TransferService.command(context, TransferService.RETRY) }, modifier = Modifier.fillMaxWidth()) { Text("Retry connection") }
                        if (state.file != null) {
                            HorizontalDivider()
                            Text(state.file!!.name, fontWeight = FontWeight.SemiBold)
                            LinearProgressIndicator(progress = { state.progress }, modifier = Modifier.fillMaxWidth())
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                Text("${sizeText(state.bytes)} / ${sizeText(state.file!!.size)}", style = MaterialTheme.typography.bodySmall)
                                Text("${(state.progress * 100).toInt()}%", style = MaterialTheme.typography.bodySmall)
                            }
                            if (state.busy) {
                                if (state.role == Role.SENDER) OutlinedButton(onClick = { TransferService.command(context, TransferService.PAUSE) }, modifier = Modifier.fillMaxWidth()) { Text(if (state.paused) "Resume sending" else "Pause sending") }
                                Text("${sizeText(state.speed.toLong())}/s · ${etaText(state.eta)}", style = MaterialTheme.typography.bodySmall)
                                OutlinedButton(onClick = { TransferService.command(context, TransferService.CANCEL) }, modifier = Modifier.fillMaxWidth()) { Text("Cancel transfer") }
                            }
                            if (state.resuming && !state.busy) OutlinedButton(onClick = { TransferService.command(context, TransferService.CANCEL) }, modifier = Modifier.fillMaxWidth()) { Text("Cancel partial download") }
                            if (state.file!!.id in state.verified) Text("Verified", color = Color(0xFF186B42), fontWeight = FontWeight.Medium)
                            if (state.saved != null) OutlinedButton(onClick = {
                                runCatching {
                                    context.startActivity(Intent(Intent.ACTION_VIEW).setData(Uri.parse(state.saved)).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
                                }.onFailure { localError = "Open Downloads/PeerLink in your file manager." }
                            }, modifier = Modifier.fillMaxWidth()) { Text("Open saved file") }
                        }
                        if (localError.isNotEmpty()) Text(localError, color = MaterialTheme.colorScheme.error)
                    }
                }
                if (state.role == Role.SENDER && state.connected) {
                    OutlinedButton(onClick = { addChooser.launch(arrayOf("*/*")) }, enabled = !state.busy && !folderLoading, modifier = Modifier.fillMaxWidth()) { Text("Add files") }
                    OutlinedButton(onClick = { addFolderToRoom = true; folderChooser.launch(null) }, enabled = !state.busy && !folderLoading, modifier = Modifier.fillMaxWidth()) { Text("Add folder") }
                    if (folderLoading) Text("Reading folder…")
                }
                if (state.files.isNotEmpty()) {
                    Text(if (state.role == Role.SENDER) "Shared files" else "Available files", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                    state.files.forEach { file ->
                        Card(colors = CardDefaults.cardColors(containerColor = Color.White)) {
                            Row(Modifier.fillMaxWidth().padding(14.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                Column(Modifier.weight(1f)) {
                                    Text(file.name, fontWeight = FontWeight.Medium)
                                    Text(sizeText(file.size), style = MaterialTheme.typography.bodySmall)
                                }
                                if (state.role == Role.RECEIVER) Button(onClick = { TransferService.command(context, TransferService.DOWNLOAD, file.id) }, enabled = state.connected && !state.busy) {
                                    Text(if (file.id in state.verified) "Again" else "Get")
                                }
                            }
                        }
                    }
                }
                if (state.room != null) {
                    OutlinedButton(onClick = { TransferService.command(context, TransferService.DISCONNECT) }, modifier = Modifier.fillMaxWidth()) { Text("Disconnect") }
                    if (state.role == Role.SENDER && state.connected) OutlinedButton(onClick = { TransferService.command(context, TransferService.KICK) }, modifier = Modifier.fillMaxWidth()) { Text("Kick peer") }
                }
                Text("You can switch apps while PeerLink runs its transfer service. Android may still stop the service under system or battery limits.", style = MaterialTheme.typography.bodySmall, color = Navy, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth())
            }
        }
    }
}
