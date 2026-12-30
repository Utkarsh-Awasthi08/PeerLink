import SwiftUI
import AppKit
import PeerLinkCore
import PeerLinkTransport

@MainActor
final class AppModel: ObservableObject {
    @Published var state = SessionState()
    @Published var role: TransferRole = .sender
    @Published var invite = ""
    @Published var selected: [URL] = []
    @Published var selectionError = ""
    @Published var selectingFolder = false
    private lazy var session = PeerSession { [weak self] state in
        DispatchQueue.main.async { self?.state = state }
    }
    func selectFiles() {
        let panel = NSOpenPanel()
        panel.title = "Choose files to share"; panel.canChooseFiles = true; panel.canChooseDirectories = false
        panel.allowsMultipleSelection = true; panel.prompt = "Choose"
        if panel.runModal() == .OK { selected = Array(Set(selected + panel.urls)).sorted { $0.path < $1.path }; selectionError = "" }
    }
    // Only the draft selection is editable. Once a room exists, its advertised
    // manifest must remain stable so requests and resumed checkpoints work.
    func removeSelectedFile(_ url: URL) {
        guard state.room == nil else { return }
        selected.removeAll { $0 == url }
    }
    func addFiles() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true; panel.canChooseDirectories = false; panel.allowsMultipleSelection = true
        if panel.runModal() == .OK { session.addFiles(panel.urls) }
    }
    func selectFolder(connected: Bool = false) {
        let panel = NSOpenPanel()
        panel.title = "Select a folder to share"
        panel.canChooseDirectories = true; panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let folder = panel.url else { return }
        let room = state.room
        selectingFolder = true; selectionError = ""
        Task {
            defer { selectingFolder = false }
            do {
                let files = try await Task.detached { try FolderSelection.files(in: folder) }.value
                guard !files.isEmpty else { selectionError = "No files found in this folder."; return }
                if connected {
                    guard state.room == room, state.connected, !state.busy else {
                        selectionError = "Wait until the current transfer finishes and choose again."; return
                    }
                    session.addFiles(files)
                } else if state.room == nil {
                    let all = Array(Set(selected + files)).sorted { $0.path < $1.path }
                    guard all.count <= 2000 else { selectionError = "Choose at most 2,000 files."; return }
                    selected = all
                }
            } catch { selectionError = "Could not read the folder. Check access and the 2,000-file limit." }
        }
    }
    func togglePause() { session.togglePause() }
    func share() { session.startSending(selected) }
    func join() { session.startReceiving(invite) }
    func get(_ file: SharedFile) {
        let panel = NSSavePanel()
        panel.title = "Save \(file.name)"
        panel.nameFieldStringValue = file.name
        panel.canCreateDirectories = true; panel.prompt = "Save"
        if panel.runModal() == .OK, let url = panel.url { session.download(file, to: url) }
    }
    func cancel() { session.cancel() }
    func shutdown() { session.shutdown() }
    func retry() { session.retry() }
    func disconnect(kick: Bool = false) { session.disconnect(kick: kick) }
    func copyRoom() {
        guard let room = state.room, state.role == .receiver || state.roomConfirmed else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(room, forType: .string)
    }
    func reveal() {
        if let url = state.savedURL { NSWorkspace.shared.activateFileViewerSelecting([url]) }
    }
}

@main
struct PeerLinkApp: App {
    @StateObject private var model = AppModel()
    var body: some Scene {
        Window("PeerLink", id: "main") {
            ContentView(model: model)
                .frame(minWidth: 540, minHeight: 540)
                .onReceive(NotificationCenter.default.publisher(for: NSApplication.willTerminateNotification)) { _ in model.shutdown() }
        }
        .defaultSize(width: 650, height: 640)
        .commands {
            CommandGroup(replacing: .newItem) {}
        }
    }
}

struct ContentView: View {
    @ObservedObject var model: AppModel
    private let blue = Color(red: 0.15, green: 0.35, blue: 0.95)
    private var state: SessionState { model.state }
    var body: some View {
        VStack(spacing: 0) {
            header
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    if state.room == nil { setup }
                    else if state.role == .sender && !state.connected { room }
                    status
                    if !model.selectionError.isEmpty { Text(model.selectionError).foregroundStyle(.red) }
                    if model.selectingFolder { ProgressView("Reading folder…") }
                    if state.file != nil { transfer }
                    if state.room != nil && !state.files.isEmpty { fileList }
                    if state.room != nil { actions }
                }
                .padding(26)
                .frame(maxWidth: 720)
                .frame(maxWidth: .infinity)
            }
            Divider()
            HStack(spacing: 8) {
                Image(systemName: "lock.shield").foregroundStyle(.secondary)
                Text("Encrypted WebRTC transport • Files are not stored on the signaling server")
                    .font(.caption).foregroundStyle(.secondary)
                Spacer()
            }
            .padding(13)
        }
        .background(Color(nsColor: .windowBackgroundColor))
    }

    private var header: some View {
        HStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 12).fill(blue.opacity(0.13)).frame(width: 45, height: 45)
                Image(systemName: "link").font(.system(size: 22, weight: .semibold)).foregroundStyle(blue)
            }
            VStack(alignment: .leading, spacing: 3) {
                Text("PeerLink").font(.system(size: 24, weight: .bold))
                Text("Share without boundaries").font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            if state.connected {
                Label(state.path ?? "Connected", systemImage: "circle.fill")
                    .font(.caption.weight(.medium)).foregroundStyle(.green)
                    .accessibilityLabel("Connection: \(state.path ?? "Connected")")
            }
        }
        .padding(22)
        .background(Color(nsColor: .controlBackgroundColor))
        .overlay(alignment: .bottom) { Divider() }
    }

    private var setup: some View {
        VStack(alignment: .leading, spacing: 15) {
            Text("Share files directly").font(.system(size: 28, weight: .semibold))
            Text("Connect to another device running PeerLink using an invite code.")
                .foregroundStyle(.secondary)
            Picker("Transfer mode", selection: $model.role) {
                Text("Send").tag(TransferRole.sender)
                Text("Receive").tag(TransferRole.receiver)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            if model.role == .sender {
                VStack(alignment: .leading, spacing: 12) {
                    Button(action: model.selectFiles) {
                        Label(model.selected.isEmpty ? "Choose files…" : "Add files…", systemImage: "folder")
                            .frame(maxWidth: .infinity)
                    }.controlSize(.large).disabled(model.selectingFolder)
                    Button { model.selectFolder() } label: { Label("Select folder…", systemImage: "folder.badge.plus").frame(maxWidth: .infinity) }.controlSize(.large).disabled(model.selectingFolder)
                    if !model.selected.isEmpty {
                        ForEach(model.selected, id: \.self) { url in
                            HStack {
                                Image(systemName: "doc").foregroundStyle(blue)
                                Text(url.lastPathComponent).lineLimit(1)
                                Spacer()
                                Button {
                                    model.removeSelectedFile(url)
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.system(size: 16))
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.borderless)
                                .help("Remove \(url.lastPathComponent)")
                                .accessibilityLabel("Remove \(url.lastPathComponent)")
                            }
                        }
                        Text("\(model.selected.count) selected").font(.caption).foregroundStyle(.secondary)
                    }
                    Button(action: model.share) { Text("Create room").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent).controlSize(.large).disabled(model.selected.isEmpty || model.selectingFolder)
                }
            } else {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Invite code").font(.headline)
                    TextField("10-character code", text: $model.invite)
                        .font(.system(.title3, design: .monospaced))
                        .textFieldStyle(.roundedBorder)
                        .onSubmit { model.join() }
                    Button(action: model.join) { Text("Join room").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent).controlSize(.large)
                        .disabled(!Wire.validCode(model.invite.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()))
                }
            }
        }
    }

    private var room: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(state.role == .sender ? "Your invite code" : "Joined room").font(.headline)
            HStack(spacing: 12) {
                Text(state.role == .sender && !state.roomConfirmed ? "Creating…" : state.room ?? "").font(.system(size: 30, weight: .semibold, design: .monospaced))
                    .textSelection(.enabled)
                    .accessibilityLabel(state.role == .sender && !state.roomConfirmed ? "Waiting for room confirmation" : "Room code \(state.room ?? "")")
                Spacer()
                Button(action: model.copyRoom) { Label("Copy", systemImage: "doc.on.doc") }
                    .controlSize(.large)
                    .disabled(state.role == .sender && !state.roomConfirmed)
            }
            .padding(15)
            .background(blue.opacity(0.09), in: RoundedRectangle(cornerRadius: 12))
            if state.role == .sender && state.roomConfirmed && !state.connected {
                Text("Open p2p-peer-link.vercel.app on the receiving device and enter this code.")
                    .font(.subheadline).foregroundStyle(.secondary)
                    .textSelection(.enabled)
            }
        }
    }
    private var status: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: state.canRetry ? "exclamationmark.triangle" : state.connected ? "checkmark.circle.fill" : "info.circle")
                .foregroundStyle(state.canRetry ? Color.orange : state.connected ? Color.green : blue)
                .padding(.top, 2)
            Text(state.status).fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.updatesFrequently)
            Spacer(minLength: 0)
            if state.canRetry { Button("Retry", action: model.retry) }
        }
        .padding(13)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10))
    }
    private var transfer: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack {
                Text(state.file?.name ?? "").font(.headline).lineLimit(2)
                Spacer()
                Text("\(Int(state.progress * 100))%").monospacedDigit().font(.headline)
            }
            ProgressView(value: state.progress).tint(blue)
                .accessibilityLabel("Transfer progress")
                .accessibilityValue("\(Int(state.progress * 100)) percent")
            HStack {
                Text("\(size(state.bytes)) of \(size(state.file?.size ?? 0))")
                Spacer()
                if state.busy {
                    Text(TransferRate.formatSpeed(state.speed))
                    if let eta = state.remaining { Text("• \(duration(eta)) remaining") }
                }
                if let file = state.file, state.verified.contains(file.id) {
                    Label("Verified", systemImage: "checkmark.seal.fill").foregroundStyle(.green)
                }
            }
            .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            if state.savedURL != nil {
                Button(action: model.reveal) { Label("Show in Finder", systemImage: "folder") }
            }
        }
        .padding(15)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 12))
    }
    private var fileList: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(state.role == .sender ? "Shared files (\(state.files.count))" : "Available files (\(state.files.count))")
                .font(.headline)
            ForEach(state.files) { file in
                HStack(spacing: 11) {
                    Image(systemName: "doc.fill").foregroundStyle(blue).frame(width: 28)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(file.name).font(.subheadline.weight(.medium)).lineLimit(2)
                        Text(size(file.size)).font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    if state.verified.contains(file.id) {
                        Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                            .accessibilityLabel("Verified")
                    }
                    if state.role == .receiver {
                        Button(state.verified.contains(file.id) ? "Again" : "Get") { model.get(file) }
                            .buttonStyle(.borderedProminent)
                            .disabled(!state.connected || state.busy)
                            .accessibilityLabel("Download \(file.name)")
                    }
                }
                .padding(12)
                .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 9))
            }
        }
    }
    private var actions: some View {
        HStack {
            if state.busy {
                if state.role == .sender { Button(state.paused ? "Resume sending" : "Pause sending", action: model.togglePause) }
                Button("Cancel transfer", role: .destructive, action: model.cancel)
            }
            if state.role == .sender && state.connected {
                Button("Add files…", action: model.addFiles).disabled(state.busy || model.selectingFolder)
                Button("Add folder…") { model.selectFolder(connected: true) }.disabled(state.busy || model.selectingFolder)
            }
            Spacer()
            if state.role == .sender && state.connected { Button("Kick receiver") { model.disconnect(kick: true) } }
            Button("Disconnect", role: .destructive) { model.disconnect() }
        }
    }
    private func size(_ bytes: Int) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)
    }
    private func duration(_ seconds: TimeInterval) -> String {
        guard seconds.isFinite, seconds > 0 else { return "—" }
        let s = Int(min(seconds, 7 * 24 * 3600))
        if s >= 3600 { return "\(s / 3600)h \((s % 3600) / 60)m" }
        if s >= 60 { return "\(s / 60)m \(s % 60)s" }
        return "\(s)s"
    }
}
