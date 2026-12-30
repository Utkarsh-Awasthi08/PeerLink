package com.peerlink.windows

import com.peerlink.core.Role
import com.peerlink.core.SharedFile
import com.peerlink.core.Wire
import java.awt.*
import java.awt.datatransfer.StringSelection
import java.awt.event.WindowAdapter
import java.awt.event.WindowEvent
import java.nio.file.Path
import java.util.Locale
import javax.swing.*
import javax.swing.border.EmptyBorder

private fun size(n: Long) = when {
    n >= 1_000_000_000 -> String.format(Locale.US, "%.2f GB", n / 1e9)
    n >= 1_000_000 -> String.format(Locale.US, "%.1f MB", n / 1e6)
    n >= 1000 -> String.format(Locale.US, "%.1f KB", n / 1e3)
    else -> "$n B"
}
fun main() = SwingUtilities.invokeLater {
    UIManager.setLookAndFeel(UIManager.getSystemLookAndFeelClassName())
    PeerWindow().isVisible = true
}

/** Desktop controls stay on the EDT; storage and transfer work use independent workers. */
private class PeerWindow : JFrame("PeerLink") {
    private var state = SessionState()
    private val session = PeerSession { SwingUtilities.invokeLater { render(it) } }
    private val draft = mutableListOf<Path>()
    private var selecting = false
    private var starting = false
    private var closing = false
    private val cards = CardLayout()
    private val body = JPanel(cards)
    private val draftModel = DefaultListModel<String>()
    private val draftList = JList(draftModel)
    private val fileModel = DefaultListModel<String>()
    private val fileList = JList(fileModel)
    private val code = JTextField(14)
    private val status = JLabel()
    private val local = JLabel(" ")
    private val path = JLabel()
    private val inviteValue = JTextField(12).apply { isEditable = false; font = Font(Font.MONOSPACED, Font.BOLD, 24) }
    private val copy = button("Copy") { Toolkit.getDefaultToolkit().systemClipboard.setContents(StringSelection(state.room.orEmpty()), null) }
    private val invitePanel = row(JLabel("Invite code"), inviteValue, copy)
    private val transferName = JLabel()
    private val progress = JProgressBar(0, 100).apply { isStringPainted = true; foreground = Color(36, 87, 219) }
    private val transferBytes = JLabel()
    private val transferRate = JLabel()
    private val transferPanel = column(transferName, progress, transferBytes, transferRate)
    private val selectFiles = button("Choose files…") { choose(false, false) }
    private val folder = button("Select folder…") { choose(true, false) }
    private val remove = button("Remove selected") { draftList.selectedIndices.reversed().forEach { draft.removeAt(it) }; refreshDraft() }
    private val create = button("Create invite") { starting = true; refreshDraft(false); session.startSending(draft.toList()) }
    private val join = button("Join room") {
        if (!Wire.validCode(code.text.trim().lowercase())) { error("Enter a valid 10-character invite."); return@button }
        starting = true; refreshDraft(false); session.startReceiving(code.text)
    }
    private val add = button("Add files…") { choose(false, true) }
    private val addFolder = button("Add folder…") { choose(true, true) }
    private val get = button("Get") { download() }
    private val pause = button("Pause sending") { session.togglePause() }
    private val cancel = button("Cancel transfer") { session.cancel() }
    private val retry = button("Retry connection") { session.retry() }
    private val kick = button("Kick receiver") { session.disconnect(true) }
    private val disconnect = button("Disconnect") { session.disconnect() }
    private val reveal = button("Show saved file") { state.saved?.let { runCatching { Desktop.getDesktop().open(Path.of(it).parent.toFile()) }.onFailure { error("Open the destination folder manually.") } } }
    private val modeCards = CardLayout()
    private val setupMode = JPanel(modeCards)
    private val sendToggle = JToggleButton("Send files", true)
    private val receiveToggle = JToggleButton("Receive files")
    private var displayedFiles: List<SharedFile> = emptyList()
    private var displayedVerified: Set<String> = emptySet()

    init {
        defaultCloseOperation = DO_NOTHING_ON_CLOSE
        minimumSize = Dimension(540, 540); size = Dimension(690, 680); setLocationRelativeTo(null)
        val header = JPanel(BorderLayout()).apply {
            background = Color(21, 51, 109); border = EmptyBorder(18, 22, 18, 22)
            add(JLabel("PeerLink").apply { foreground = Color.WHITE; font = font.deriveFont(Font.BOLD, 27f) }, BorderLayout.WEST)
            add(JLabel("Share without boundaries").apply { foreground = Color.WHITE }, BorderLayout.EAST)
        }
        ButtonGroup().apply { add(sendToggle); add(receiveToggle) }
        sendToggle.addActionListener { modeCards.show(setupMode, "send") }
        receiveToggle.addActionListener { modeCards.show(setupMode, "receive") }
        setupMode.add(column(JLabel("Files to share"), row(selectFiles, folder), JScrollPane(draftList).apply { preferredSize = Dimension(460, 200) }, row(remove, create)), "send")
        setupMode.add(column(JLabel("Enter the sender’s invite code"), row(code, join)), "receive")
        draftList.addListSelectionListener { refreshDraft(false) }
        fileList.selectionMode = ListSelectionModel.SINGLE_SELECTION
        fileList.addListSelectionListener { refreshActions() }
        code.addActionListener { if (join.isEnabled) join.doClick() }
        body.add(column(row(sendToggle, receiveToggle), setupMode), "setup")
        body.add(column(invitePanel, path, transferPanel, JLabel("Shared files"), JScrollPane(fileList).apply { preferredSize = Dimension(460, 175) },
            row(add, addFolder, get, reveal), row(pause, cancel, retry), row(kick, disconnect)), "session")
        val content = JPanel(BorderLayout(10, 12)).apply {
            border = EmptyBorder(18, 22, 18, 22)
            add(column(status, local), BorderLayout.NORTH)
            add(JScrollPane(body).apply { border = null; horizontalScrollBarPolicy = ScrollPaneConstants.HORIZONTAL_SCROLLBAR_NEVER }, BorderLayout.CENTER)
            add(JLabel("Encrypted WebRTC transport · No file storage on the signaling server"), BorderLayout.SOUTH)
        }
        add(header, BorderLayout.NORTH); add(content, BorderLayout.CENTER)
        progress.accessibleContext.accessibleName = "Transfer progress"
        local.foreground = Color(175, 40, 40)
        addWindowListener(object : WindowAdapter() {
            override fun windowClosing(e: WindowEvent) {
                if (closing) return
                if (state.room != null && JOptionPane.showConfirmDialog(this@PeerWindow, "Close PeerLink and end this session?", "End session", JOptionPane.YES_NO_OPTION) != JOptionPane.YES_OPTION) return
                closing = true
                session.disconnect()
                Timer(2100) { session.stop { SwingUtilities.invokeLater { dispose(); kotlin.system.exitProcess(0) } } }.apply { isRepeats = false; start() }
            }
        })
        render(state)
    }
    private fun button(label: String, action: () -> Unit) = JButton(label).apply { addActionListener { action() } }
    private fun row(vararg items: Component) = JPanel(FlowLayout(FlowLayout.LEFT, 7, 4)).apply { items.forEach { add(it) }; alignmentX = Component.LEFT_ALIGNMENT }
    private fun column(vararg items: JComponent) = JPanel().apply {
        layout = BoxLayout(this, BoxLayout.Y_AXIS)
        items.forEach { it.alignmentX = Component.LEFT_ALIGNMENT; add(it); add(Box.createVerticalStrut(7)) }
    }
    private fun error(message: String) { local.text = message }
    private fun refreshDraft(rebuild: Boolean = true) {
        if (rebuild) { draftModel.clear(); draft.forEach { draftModel.addElement(it.toString()) } }
        val ready = !selecting && !starting
        selectFiles.isEnabled = ready; folder.isEnabled = ready
        remove.isEnabled = ready && !draftList.isSelectionEmpty
        create.isEnabled = ready && draft.isNotEmpty()
        join.isEnabled = ready; sendToggle.isEnabled = ready; receiveToggle.isEnabled = ready
    }
    private fun choose(isFolder: Boolean, connected: Boolean) {
        val chooser = JFileChooser().apply {
            fileSelectionMode = if (isFolder) JFileChooser.DIRECTORIES_ONLY else JFileChooser.FILES_ONLY
            isMultiSelectionEnabled = !isFolder
        }
        if (chooser.showOpenDialog(this) != JFileChooser.APPROVE_OPTION) return
        val paths = if (isFolder) listOf(chooser.selectedFile.toPath()) else chooser.selectedFiles.map { it.toPath() }
        val room = state.room
        selecting = true; error(if (isFolder) "Reading folder…" else " "); refreshDraft(false); refreshActions()
        object : SwingWorker<List<Path>, Unit>() {
            override fun doInBackground() = if (isFolder) selectFolder(paths.single()) else paths.map { it.toAbsolutePath().normalize() }
            override fun done() {
                selecting = false
                try {
                    val selected = get()
                    require(selected.isNotEmpty()) { "No files found in the folder." }
                    if (connected) {
                        require(this@PeerWindow.state.room == room && this@PeerWindow.state.connected && !this@PeerWindow.state.busy) { "Wait for the transfer to finish and choose again." }
                        session.addFiles(selected)
                    } else if (this@PeerWindow.state.room == null) {
                        val all = (draft + selected).distinct()
                        require(all.size <= 2000) { "Choose at most 2,000 files." }
                        draft.clear(); draft.addAll(all)
                    }
                    error(" ")
                } catch (e: Exception) { error(e.cause?.message ?: e.message ?: "Cannot read selection.") }
                refreshDraft(); refreshActions()
            }
        }.execute()
    }
    private fun download() {
        val file = state.files.getOrNull(fileList.selectedIndex) ?: return
        val chooser = JFileChooser().apply { selectedFile = Path.of(System.getProperty("user.home"), "Downloads", file.name).toFile(); dialogTitle = "Save " + file.name }
        if (chooser.showSaveDialog(this) == JFileChooser.APPROVE_OPTION) session.download(file.id, chooser.selectedFile.toPath())
    }
    private fun refreshActions() {
        val sender = state.role == Role.SENDER
        val idle = state.connected && !state.busy && !state.resuming && !selecting
        add.isVisible = sender && state.connected; addFolder.isVisible = add.isVisible
        add.isEnabled = idle; addFolder.isEnabled = idle
        get.isVisible = !sender; get.isEnabled = idle && fileList.selectedIndex in state.files.indices
        get.text = if (state.files.getOrNull(fileList.selectedIndex)?.id in state.verified) "Again" else "Get"
        pause.isVisible = sender && state.busy; pause.text = if (state.paused) "Resume sending" else "Pause sending"
        cancel.isVisible = state.busy || state.resuming; retry.isVisible = state.retry
        kick.isVisible = sender && state.connected; reveal.isVisible = state.saved != null
    }
    private fun render(next: SessionState) {
        state = next; starting = false
        status.text = next.status
        cards.show(body, if (next.room == null) "setup" else "session")
        invitePanel.isVisible = next.role == Role.SENDER && !next.connected
        inviteValue.text = if (next.confirmed) next.room.orEmpty() else "Creating…"
        copy.isEnabled = next.confirmed
        path.text = next.path ?: "Encrypted connection established"
        path.isVisible = next.connected; path.foreground = Color(24, 107, 66)
        transferPanel.isVisible = next.file != null; transferName.text = next.file?.name ?: ""
        progress.value = (next.progress * 100).toInt()
        transferBytes.text = size(next.bytes) + " / " + size(next.file?.size ?: 0) + if (next.file?.id in next.verified) " · Verified" else ""
        transferRate.text = if (next.busy) size(next.speed.toLong()) + "/s · " + (next.eta?.toLong()?.let { "%dm %ds remaining".format(it / 60, it % 60) } ?: "Estimating time…") else ""
        if (next.files != displayedFiles || next.verified != displayedVerified) {
            val index = fileList.selectedIndex
            displayedFiles = next.files; displayedVerified = next.verified
            fileModel.clear(); next.files.forEach { fileModel.addElement(it.name + "  —  " + size(it.size) + if (it.id in next.verified) "  ✓ Verified" else "") }
            if (index in next.files.indices) fileList.selectedIndex = index
            else if (next.files.isNotEmpty()) fileList.selectedIndex = 0
        }
        refreshDraft(false); refreshActions()
        body.revalidate(); body.repaint()
    }
}
