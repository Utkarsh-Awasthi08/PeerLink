import { generateTransferId } from '@/lib/roomCode';
import { Transfer, manifest as validateManifest, safeName, type Sink, type TransferFile } from '@/lib/transfer/protocol.mjs';
import { StorageUnavailableError, canOfferMemoryDownload } from '@/lib/transfer/storagePolicy.mjs';
import { DownloadDestination } from './destination';
import { explainFailure } from './errors';
import { PeerStore, type Role, type ReceivedFile } from './state';
import { TransferWakeLock } from './wakeLock';
import { TransferRate } from './transferRate';

interface Events {
  opened(): void;
  closed(): void;
  ended(): void;
  cancelled(): void;
  manualDownload(): void;
}
interface Operation {
  controller: AbortController;
  file: TransferFile;
  preserve: boolean;
  setupDone?: Promise<void>;
  savedToFolder?: boolean;
  browserAccepted?: boolean;
}

/** Holds one data channel/transfer engine, staged files, and transfer-scoped resources. */
export class TransferSession {
  private channel: RTCDataChannel | null = null;
  private engine: Transfer | null = null;
  private files: File[] = [];
  private ids = new WeakMap<File, string>();
  private operation: Operation | null = null;
  private resumeId: string | null = null;
  private cleanup: Promise<void> = Promise.resolve();
  private paused = false;
  private busy = false;
  private readonly metric = new TransferRate();
  private metricTimer: ReturnType<typeof setInterval> | null = null;
  private metricProgress: { bytes: number; total: number } | null = null;

  private resetMetric() {
    this.metric.reset();
    this.metricProgress = null;
    if (this.metricTimer !== null) clearInterval(this.metricTimer);
    this.metricTimer = null;
  }

  private sampleProgress(bytes: number, total: number) {
    if (!this.operation || this.store.getSnapshot().isPaused) return null;
    this.metricProgress = { bytes, total };
    if (this.metricTimer === null) {
      this.metricTimer = setInterval(() => {
        if (!this.metricProgress || !this.operation || this.store.getSnapshot().isPaused) return;
        const p = this.metricProgress;
        const sample = this.metric.sample(performance.now(), p.bytes, p.total);
        if (sample) this.store.update({ speedBytesPerSec: sample.speed, etaSeconds: sample.eta });
      }, 500);
    }
    return this.metric.sample(performance.now(), bytes, total);
  }
  private readonly destination = new DownloadDestination();
  private readonly wake = new TransferWakeLock();

  constructor(private readonly role: Role, private readonly store: PeerStore, private readonly events: Events) {}

  get isOpen() { return this.channel?.readyState === 'open'; }
  get hasChannel() { return this.channel !== null; }

  private finishUI() {
    this.resetMetric();
    this.busy = false;
    this.paused = false;
    this.wake.release();
    const checksumProgresses = Object.fromEntries(Object.entries(this.store.getSnapshot().checksumProgresses).filter(([, p]) => p.complete));
    this.store.update({ downloadingIndex: null, isStreaming: false, isPaused: false, speedBytesPerSec: 0, etaSeconds: null, checksumProgresses });
  }

  clearResume() { this.resumeId = null; }

  private endOperation(preserve: boolean) {
    this.resetMetric();
    const operation = this.operation;
    this.operation = null;
    if (operation) {
      operation.preserve = preserve;
      operation.controller.abort();
    }
  }

  /** Detach synchronously before awaiting old storage cleanup; stale handlers cannot update the new session. */
  async detach(preserve: boolean) {
    const engine = this.engine, channel = this.channel, operation = this.operation;
    if (preserve && this.role === 'receiver') {
      this.resumeId = engine?.receiving?.file.id || this.operation?.file.id || this.resumeId;
    } else this.clearResume();
    this.engine = null;
    this.channel = null;
    this.endOperation(preserve);
    engine?.close();
    if (channel) {
      channel.onmessage = null; channel.onopen = null; channel.onclose = null; channel.onerror = null;
      channel.close();
    }
    this.finishUI();
    this.store.update({ transferChunkSize: null });
    this.cleanup = Promise.allSettled([this.cleanup, engine?.finishReceive(false, preserve), operation?.setupDone]).then(() => {});
    await this.cleanup;
  }

  resetPeerProgress() {
    this.store.update({ progress: 0, fileProgresses: {}, fileBytes: {}, checksumProgresses: {}, transferChunkSize: null, queuedFiles: new Set(), completedFiles: new Set(), storageFallbackIndex: null });
  }

  clearManifest() {
    this.store.update({ manifest: [], progress: 0, fileProgresses: {}, fileBytes: {}, checksumProgresses: {}, transferChunkSize: null, storageFallbackIndex: null });
  }

  clearSharedFiles() {
    this.files = [];
    this.clearManifest();
  }

  publishManifest() {
    if (this.isOpen && this.store.getSnapshot().isPeerConnected)
      this.engine?.emit({ type: 'manifest', files: this.store.getSnapshot().manifest });
  }

  shareFiles = (files: File[]): boolean => {
    try {
      const manifest = validateManifest(files.map((file, index) => {
        let id = this.ids.get(file);
        if (!id) { id = generateTransferId(); this.ids.set(file, id); }
        return { id, index, name: safeName(file.name), size: file.size };
      }));
      this.files = [...files];
      this.store.update({ manifest });
      this.publishManifest();
      return true;
    } catch (error) {
      this.store.status('error', explainFailure(error, 'manifest').message);
      return false;
    }
  };

  addFiles = (files: File[]) => {
    const all = [...this.files];
    for (const file of files) {
      if (!all.some(f => f.name === file.name && f.size === file.size)) all.push(file);
    }
    return this.shareFiles(all);
  };

  sendQueueSignal = (index: number) => {
    const file = this.store.getSnapshot().manifest.find(f => f.index === index);
    if (file && this.isOpen) this.engine?.emit({ type: 'queue', id: file.id, index });
  };

  attach(channel: RTCDataChannel, getSendLimit: () => number | undefined = () => undefined) {
    if (this.engine) { channel.close(); return; }
    this.channel = channel;
    channel.binaryType = 'arraybuffer';
    const current = () => this.engine === engine && this.channel === channel;
    const engine = new Transfer(data => {
      if (channel.readyState !== 'open') throw new Error('Connection closed');
      if (typeof data === 'string') channel.send(data); else channel.send(data);
    }, {
      manifest: items => {
        if (!current() || this.role !== 'receiver') return;
        this.store.update({ manifest: items });
        if (!this.busy) this.store.status('ready', 'Ready to download.');
        if (this.resumeId && !this.busy && this.store.getSnapshot().autoDownloadAllowed) {
          const item = items.find(f => f.id === this.resumeId);
          this.clearResume();
          if (item) void this.requestFile(item.index);
        }
      },
      queue: request => {
        if (!current() || this.role !== 'sender') return;
        if (this.store.getSnapshot().manifest.some(f => f.index === request.index && f.id === request.id))
          this.store.update({ queuedFiles: new Set(this.store.getSnapshot().queuedFiles).add(request.index) });
      },
      request: request => {
        if (!current() || this.role !== 'sender' || engine.sending || !this.store.getSnapshot().isPeerConnected) return;
        const file = this.store.getSnapshot().manifest.find(f => f.id === request.id && f.index === request.index);
        if (!file) return;
        const source = this.files[file.index];
        if (!source) return;
        this.events.manualDownload();
        this.beginOperation(file);
        const operation = this.operation!;
        this.resetMetric();
        const queued = new Set(this.store.getSnapshot().queuedFiles);
        queued.delete(file.index);
        const completed = new Set(this.store.getSnapshot().completedFiles);
        completed.delete(file.index);
        this.store.update({ queuedFiles: queued, completedFiles: completed, isStreaming: true, progress: 0,
          fileProgresses: { ...this.store.getSnapshot().fileProgresses, [file.index]: 0 }, fileBytes: { ...this.store.getSnapshot().fileBytes, [file.index]: 0 } });
        this.store.status('preparing', request.offset ? 'Checking the saved source prefix…' : 'Preparing the first checksum block…');
        void engine.sendFile(file, source, request, () => this.paused).catch(error => {
          if (!current() || this.operation !== operation) return;
          try { engine.emit({ type: 'cancel', id: file.id }); } catch {}
          this.store.status('error', explainFailure(error, 'upload').message);
        }).finally(() => {
          if (current() && this.operation === operation) { this.endOperation(false); this.finishUI(); }
        });
      },
      chunkSize: bytes => {
        if (current()) this.store.update({ transferChunkSize: bytes });
      },
      progress: (index, bytes, total) => {
        if (!current()) return;
        const progress = total ? Math.floor(bytes / total * 100) : 100;
        const patch: Parameters<PeerStore['update']>[0] = {
          progress, fileProgresses: { ...this.store.getSnapshot().fileProgresses, [index]: progress },
          fileBytes: { ...this.store.getSnapshot().fileBytes, [index]: bytes },
        };
        if (this.store.getSnapshot().statusKind === 'preparing' && !this.paused)
          this.store.status('transferring', this.role === 'sender' ? 'Sending file…' : 'Receiving file…');
        const sample = this.sampleProgress(bytes, total);
        if (sample) {
          patch.speedBytesPerSec = sample.speed;
          patch.etaSeconds = sample.eta;
        }
        this.store.update(patch);
      },
      complete: file => {
        if (!current()) return;
        const savedToFolder = this.operation?.savedToFolder;
        const browserAccepted = this.operation?.browserAccepted;
        this.clearResume();
        this.endOperation(false);
        this.finishUI();
        this.store.update({ progress: 100, fileProgresses: { ...this.store.getSnapshot().fileProgresses, [file.index]: 100 }, fileBytes: { ...this.store.getSnapshot().fileBytes, [file.index]: file.size } });
        if (browserAccepted === false) return;
        this.store.status('complete', savedToFolder ? 'File verified and saved to the selected folder.' : 'File verified. Browser download requested; check your downloads.');
      },
      sent: file => {
        if (!current()) return;
        this.store.update({ completedFiles: new Set(this.store.getSnapshot().completedFiles).add(file.index),
          progress: 100, fileProgresses: { ...this.store.getSnapshot().fileProgresses, [file.index]: 100 }, fileBytes: { ...this.store.getSnapshot().fileBytes, [file.index]: file.size } });
        this.store.status('complete', 'File sent successfully and verified.');
      },
      error: (error, protocolClosed = false) => {
        if (!current()) return;
        const issue = explainFailure(error, this.role === 'sender' ? 'upload' : 'download');
        if (issue.reconnect && this.operation) this.resumeId = this.operation.file.id;
        this.endOperation(issue.reconnect);
        this.finishUI();
        if (!issue.reconnect) this.events.cancelled();
        const fatal = protocolClosed || /peer exceeded receive window|unsupported transfer protocol|invalid acknowledged offset|unexpected acknowledgement|cancellation acknowledgement timed out/i.test(error.message);
        this.store.status('error', issue.message, fatal);
        if (issue.reconnect || fatal) channel.close();
      },
      cancel: () => {
        if (!current()) return;
        this.endOperation(false);
        this.clearResume();
        this.store.update({ queuedFiles: new Set() });
        this.finishUI();
        this.events.cancelled();
        this.store.status('cancelled', this.role === 'sender' ? 'Transfer cancelled by receiver. Waiting for another file request.' : 'Transfer cancelled by peer. Choose Get to download again.');
      },
      preparing: progress => {
        if (!current() || !this.operation) return;
        if (progress) this.store.update({ checksumProgresses: {
          ...this.store.getSnapshot().checksumProgresses, [this.operation.file.id]: progress,
        } });
        const snapshot = this.store.getSnapshot();
        if (!snapshot.isPaused && snapshot.statusKind === 'preparing') this.store.status('preparing', progress?.complete
          ? 'Source checksum complete. Waiting for transfer…' : this.role === 'sender'
            ? 'Preparing checksum blocks…' : 'Sender is preparing checksum blocks…');
      },
      end: () => { if (current() && this.role === 'receiver') this.events.ended(); },
      pause: value => {
        if (!current()) return;
        this.resetMetric();
        this.store.update({ isPaused: value, speedBytesPerSec: 0, etaSeconds: null });
        this.store.status(value ? 'paused' : 'transferring', value ? 'Transfer paused.' : 'Transfer resumed.');
      },
    }, undefined, undefined, getSendLimit);
    this.engine = engine;
    channel.onmessage = e => { if (current()) engine.input(e.data); };
    let opened = false;
    channel.onopen = () => {
      if (!current() || opened) return;
      opened = true;
      this.events.opened();
      if (this.role === 'sender') this.publishManifest();
    };
    channel.onclose = () => { if (current()) this.events.closed(); };
    channel.onerror = () => { if (current()) channel.close(); };
    if (channel.readyState === 'open') {
      // Some browsers can dispatch ondatachannel after the channel is open.
      channel.onopen(new Event('open'));
    }
  }

  private beginOperation(file: TransferFile) {
    this.endOperation(false);
    const checksumProgresses = { ...this.store.getSnapshot().checksumProgresses };
    delete checksumProgresses[file.id];
    this.store.update({ checksumProgresses, transferChunkSize: null });
    this.operation = { controller: new AbortController(), file, preserve: false };
    this.busy = true;
    this.paused = false;
    void this.wake.acquire();
  }

  requestFile = async (index: number, explicitMemoryChoice = false): Promise<boolean> => {
    const engine = this.engine;
    const file = this.store.getSnapshot().manifest.find(f => f.index === index);
    if (this.role !== 'receiver' || !file || this.busy) return false;
    if (!engine || !this.isOpen) {
      this.store.status('error', 'The sender is not connected. Wait for reconnection or retry the invite.', true);
      return false;
    }
    this.events.manualDownload();
    this.beginOperation(file);
    const operation = this.operation!;
    let setupFinished!: () => void;
    operation.setupDone = new Promise<void>(resolve => { setupFinished = resolve; });
    this.resumeId = file.id;
    this.store.update({ progress: 0, downloadingIndex: index, storageFallbackIndex: null, fileBytes: { ...this.store.getSnapshot().fileBytes, [index]: 0 }, fileProgresses: { ...this.store.getSnapshot().fileProgresses, [index]: 0 } });
    this.store.status('preparing', 'Preparing download…');
    const current = () => this.engine === engine && this.operation === operation && !operation.controller.signal.aborted;
    let sink: Sink | undefined;
    let registered = false;
    try {
      sink = await this.destination.open(file, explicitMemoryChoice, operation.controller.signal, received => {
        if (current()) {
          operation.savedToFolder = received.handledByStream;
          this.store.update({ receivedFile: received });
        }
      });
      if (!current()) {
        await sink.abort(operation.preserve);
        return false;
      }
      this.resetMetric();
      const receiving = engine.receive(file, sink);
      registered = engine.receiving?.sink === sink;
      await receiving;
      if (!current()) return false;
      if (this.store.getSnapshot().statusKind === 'preparing' && !this.store.getSnapshot().checksumProgresses[file.id])
        this.store.status('preparing', sink.offset ? 'Checking the saved source prefix…' : 'Waiting for the first checksum block…');
      return true;
    } catch (error) {
      // receive() registers storage before sending the first request. If that
      // send throws (e.g. network changed while Get was clicked), keep the
      // checkpoint and retry the connection instead of treating it as Cancel.
      const requestInterrupted = registered && engine.receiving?.sink === sink && current();
      if (requestInterrupted) operation.preserve = true;
      try {
        // If receive() registered the sink before failing, finish through the engine.
        if (engine.receiving?.sink === sink) await engine.finishReceive(false, operation.preserve);
        else if (!registered) await sink?.abort(operation.preserve);
      } catch {}
      if (!current()) return false;
      if (requestInterrupted) {
        this.endOperation(true);
        this.finishUI();
        this.store.status('reconnecting', 'Connection interrupted. Reconnecting; saved disk downloads may resume.');
        this.closeChannel();
        return false;
      }
      const issue = explainFailure(error);
      const fallback = !explicitMemoryChoice && error instanceof StorageUnavailableError && canOfferMemoryDownload(file.size);
      this.endOperation(false);
      this.finishUI();
      this.events.cancelled();
      this.store.update({ storageFallbackIndex: fallback ? index : null });
      this.store.status('error', issue.message);
      return false;
    } finally { setupFinished(); }
  };

  consumeReceivedFile = (received: ReceivedFile, browserAccepted = true) => {
    if (this.store.getSnapshot().receivedFile !== received) return;
    this.store.update({ receivedFile: null });
    if (!browserAccepted) {
      if (this.operation) this.operation.browserAccepted = false;
      this.events.cancelled();
      this.store.status('error', 'The browser could not start the save. Allow downloads or select a writable folder, then choose Get again.');
    }
  };

  requestMemoryDownload = () => {
    const index = this.store.getSnapshot().storageFallbackIndex;
    if (index !== null) return this.requestFile(index, true);
    return Promise.resolve(false);
  };

  pause = () => {
    if (!this.engine?.sending || !this.isOpen) return;
    this.paused = true;
    this.resetMetric();
    this.store.update({ isPaused: true, speedBytesPerSec: 0, etaSeconds: null });
    this.engine.emit({ type: 'pause' });
    this.store.status('paused', 'Transfer paused.');
  };

  resume = () => {
    if (!this.engine?.sending || !this.isOpen) return;
    this.paused = false;
    this.resetMetric();
    this.store.update({ isPaused: false, speedBytesPerSec: 0, etaSeconds: null });
    this.engine.emit({ type: 'resume' });
    this.store.status('transferring', 'Transfer resumed.');
  };

  cancelTransfer = async () => {
    const engine = this.engine, operation = this.operation;
    this.endOperation(false);
    this.clearResume();
    this.events.cancelled();
    this.store.update({ queuedFiles: new Set(), storageFallbackIndex: null });
    this.store.status('cancelled', 'Cancelling transfer and cleaning up local storage…');
    try {
      await engine?.cancel();
      await operation?.setupDone;
      if (this.engine === engine && !this.operation) this.store.status('cancelled', 'Transfer cancelled. Choose Get to download again.');
    } catch {
      if (this.engine === engine) this.store.status('error', 'Transfer cancelled, but local cleanup could not finish. Clear PeerLink site data if storage remains occupied.');
    } finally {
      await operation?.setupDone;
      if (this.engine === engine && this.operation === null) this.finishUI();
    }
  };

  announceEnd(reason: 'disconnect' | 'kick') {
    return this.isOpen ? this.engine?.endSession(reason).catch(() => {}) : undefined;
  }

  closeChannel() { this.channel?.close(); }

  setDownloadDirectory = async () => {
    try {
      const name = await this.destination.selectFolder();
      this.store.update({ downloadDirectoryName: name });
      return true;
    } catch (error) {
      const issue = explainFailure(error, 'folder');
      this.store.status(issue.kind === 'cancelled' ? 'cancelled' : 'error', issue.message);
      return false;
    }
  };

  clearDownloadDirectory = () => {
    this.destination.clearFolder();
    this.store.update({ downloadDirectoryName: null });
    this.store.status('ready', 'Browser downloads selected. Choose Get to download.');
  };
}
