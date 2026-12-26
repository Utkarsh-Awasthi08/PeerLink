import { bounded, type Sink, type TransferFile } from '@/lib/transfer/protocol.mjs';
import { diskSink, memorySink } from '@/lib/transfer/storage';
import { StorageUnavailableError } from '@/lib/transfer/storagePolicy.mjs';
import { PeerProblem } from './errors';
import type { ReceivedFile } from './state';

export const FOLDER_EXPORT_TIMEOUT_MS = 120_000;

function discardStage(id: string) {
  void navigator.storage?.getDirectory?.().then(root => root.getDirectoryHandle('peerlink-transfers'))
    .then(dir => dir.removeEntry(id)).catch(() => {});
}

/** Destination selection is separate from protocol and UI. The folder is captured per request. */
export class DownloadDestination {
  private directory: FileSystemDirectoryHandle | null = null;

  async selectFolder() {
    const win = window as unknown as { showDirectoryPicker?: (options: { mode: string }) => Promise<FileSystemDirectoryHandle> };
    if (!win.showDirectoryPicker) throw new PeerProblem('storage-unavailable', 'Folder selection is not available in this browser. Use the browser download instead.');
    this.directory = await win.showDirectoryPicker({ mode: 'readwrite' });
    return this.directory.name;
  }

  clearFolder() { this.directory = null; }

  async open(file: TransferFile, explicitMemory: boolean, signal: AbortSignal, completed: (file: ReceivedFile) => void): Promise<Sink> {
    const directory = this.directory;
    const onDone = async (blob: Blob) => {
      if (signal.aborted) throw new PeerProblem('cancelled', 'Download cancelled.');
      if (directory) {
        const handle = await bounded(directory.getFileHandle(file.name, { create: true }), signal);
        // Abort any writer which resolves after a cancelled/timed-out permission request.
        const pending = handle.createWritable();
        let writer: FileSystemWritableFileStream;
        try { writer = await bounded(pending, signal); }
        catch (error) { void pending.then(w => w.abort()).catch(() => {}); throw error; }
        const exportController = new AbortController();
        const abort = () => exportController.abort();
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        try {
          await bounded(blob.stream().pipeTo(writer, { signal: exportController.signal }), signal, FOLDER_EXPORT_TIMEOUT_MS);
        } catch (error) {
          exportController.abort();
          void writer.abort().catch(() => {});
          throw error;
        } finally { signal.removeEventListener('abort', abort); }
        if (signal.aborted) throw new PeerProblem('cancelled', 'Download cancelled.');
        completed({ id: file.id, blob: new Blob([]), filename: file.name, index: file.index, handledByStream: true });
        discardStage(file.id);
      } else {
        completed({ id: file.id, blob, filename: file.name, index: file.index, cleanup: () => discardStage(file.id) });
      }
    };

    if (explicitMemory) return memorySink(file.size, onDone, true);
    if (typeof navigator.storage?.getDirectory === 'function') {
      const estimate = await bounded(navigator.storage.estimate?.().catch(() => ({} as StorageEstimate)) ?? Promise.resolve({} as StorageEstimate), signal);
      if (estimate.quota && file.size > estimate.quota)
        throw new PeerProblem('storage-quota', 'This file exceeds the browser storage quota. Free space or use a browser with more disk storage.');
      if (signal.aborted) throw new PeerProblem('cancelled', 'Download cancelled.');
      return diskSink(file.id, file.size, onDone);
    }
    try { return memorySink(file.size, onDone); }
    catch (error) { throw new StorageUnavailableError('disk-api-unavailable', error); }
  }
}
