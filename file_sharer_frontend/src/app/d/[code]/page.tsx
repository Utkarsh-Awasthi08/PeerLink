'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { usePeerLink } from '@/hooks/usePeerLink';
import TransferStats from '@/components/TransferStats';
import TransferStatus from '@/components/TransferStatus';
import ChecksumStatus from '@/components/ChecksumStatus';
import { requestBrowserDownload } from '@/lib/peer/browserDownload';
import toast from 'react-hot-toast';
import { FiShield, FiLock, FiDownload, FiFile, FiClock, FiX, FiFolder } from 'react-icons/fi';

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function DownloadPage() {
  const [code, setCode] = useState<string>('');

  // Track verified files by transfer ID, not an index that can be reused in another room.
  const [downloadedIds, setDownloadedIds] = useState<Set<string>>(new Set());
  const handledFiles = useRef(new WeakSet<object>());
  const [downloadQueue, setDownloadQueue] = useState<number[]>([]);
  // Briefly disables a "Get" button right after it's clicked, covering the gap
  // between the click and downloadingIndex actually committing — without this,
  // a second click landing in that gap looks identical to a fresh click (isBusy
  // is still false) and would fire a second, redundant requestFile call.
  const [pendingRequestIndex, setPendingRequestIndex] = useState<number | null>(null);

  const {
    status,
    statusKind,
    canRetryConnection,
    retryConnection,
    consumeReceivedFile,
    progress,
    checksumProgresses,
    transferChunkSize,
    isPaused,
    speedBytesPerSec,
    etaSeconds,
    receivedFile,
    manifest,
    downloadingIndex,
    isPeerConnected,
    connectionPath,
    requestFile,
    sendQueueSignal,
    cancelTransfer,
    connect,
    disconnect,
    downloadDirectoryName,
    setDownloadDirectory,
    clearDownloadDirectory,
    storageFallbackIndex,
    cancelledTransferVersion,
    autoDownloadAllowed,
    requestMemoryDownload,
  } = usePeerLink({ role: 'receiver' });

  useEffect(() => {
    const pathCode = (window.location.pathname.split('/').pop() || '').toLowerCase();
    setCode(pathCode);
    connect(pathCode);

    return () => {
      disconnect();
    };
  }, [connect, disconnect]);

  // A user cancellation stops the whole pending queue until a new Get action.
  useEffect(() => {
    setDownloadQueue([]);
    setPendingRequestIndex(null);
  }, [cancelledTransferVersion]);

  // A verified file can be handed to the browser only once, including effect replay.
  useEffect(() => {
    if (!receivedFile || handledFiles.current.has(receivedFile)) return;
    handledFiles.current.add(receivedFile);
    try {
      requestBrowserDownload(receivedFile);
      setDownloadedIds(prev => new Set(prev).add(receivedFile.id));
      toast.success(receivedFile.handledByStream ? 'Verified file saved to the selected folder.' : 'Verified file: browser download requested.');
      consumeReceivedFile(receivedFile);
    } catch {
      consumeReceivedFile(receivedFile, false);
    }
  }, [receivedFile, consumeReceivedFile]);

  // Process the download queue sequentially
  useEffect(() => {
    if (autoDownloadAllowed && isPeerConnected && downloadingIndex === null && downloadQueue.length > 0) {
      const nextIndex = downloadQueue[0];
      setDownloadQueue((prev) => prev.slice(1));
      requestFile(nextIndex);
    }
  }, [downloadQueue, downloadingIndex, requestFile, isPeerConnected, autoDownloadAllowed]);

  const requestFromUI = useCallback((index: number) => {
    setPendingRequestIndex(index);
    void requestFile(index).finally(() => setPendingRequestIndex(prev => prev === index ? null : prev));
  }, [requestFile]);

  const allDownloaded = manifest.length > 0 && manifest.every(file => downloadedIds.has(file.id));

  const handleDownloadAll = () => {
    if (!isPeerConnected) return;
    const indices = manifest
      .filter(file => (allDownloaded || !downloadedIds.has(file.id)) && file.index !== downloadingIndex)
      .map(file => file.index);
    if (!indices.length) return;
    // Download All is an explicit user action. Start the first file immediately
    // so a cancelled/failed queue cannot silently stay disabled.
    if (downloadingIndex === null) {
      const [first, ...remaining] = indices;
      setDownloadQueue(remaining);
      remaining.forEach(sendQueueSignal);
      requestFromUI(first);
    } else {
      setDownloadQueue(indices);
      indices.forEach(sendQueueSignal);
    }
  };

  // Detect if the browser supports showDirectoryPicker (Chromium desktop only)
  const supportsDirectoryPicker =
    typeof window !== 'undefined' && 'showDirectoryPicker' in window;

  const handleSetFolder = async () => {
    const ok = await setDownloadDirectory();
    if (ok) {
      toast.success('Download folder selected for verified files.');
    }
  };


  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-blue-50 via-indigo-50 to-purple-50 p-4 sm:p-6 md:p-8">
      <div className="bg-white rounded-3xl p-6 sm:p-8 shadow-2xl border border-gray-100 max-w-2xl w-full transition-all">

        {/* Header */}
        <div className="text-center mb-6">
          <h1 className="text-4xl font-black tracking-tight text-transparent bg-clip-text bg-gradient-to-r from-blue-600 to-indigo-600">
            PeerLink
          </h1>
          <p className="text-gray-500 text-sm font-medium mt-1">Secure P2P File Transfer</p>
        </div>

        {/* Room + encryption badges */}
        <div className="flex flex-wrap gap-2 justify-center mb-6">
          <div className="text-sm bg-gray-100 text-gray-700 px-3 py-1.5 rounded-full font-mono">
            Room: <strong className="break-all">{code}</strong>
          </div>
          <div className="flex items-center gap-1 text-sm bg-green-100 text-green-700 px-3 py-1.5 rounded-full font-semibold">
            <FiLock aria-hidden="true" className="w-3.5 h-3.5" /> Encrypted transport
          </div>
        </div>

        <div className="mb-6">
          <TransferStatus kind={statusKind} message={status}
            retry={canRetryConnection ? retryConnection : undefined} />
          {isPeerConnected && connectionPath && (
            <p className="mt-2 text-xs text-gray-600">Connection: {connectionPath === 'relay' ? 'TURN relay' : 'Direct (P2P)'}</p>
          )}
          {transferChunkSize !== null && (
            <p className="text-xs text-gray-500">File chunk size: {transferChunkSize / 1024} KiB</p>
          )}
        </div>

        {storageFallbackIndex !== null && (
          <div className="mb-6 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
            <p>Try a regular browser window to save to disk. For this file, you can also
              choose a memory download (up to 64 MiB). It uses RAM and cannot resume
              after a disconnect or page reload.</p>
            <button onClick={requestMemoryDownload}
              disabled={!isPeerConnected || downloadingIndex !== null}
              className="mt-3 rounded-lg bg-blue-600 px-4 py-2 font-semibold text-white disabled:opacity-50">
              Download this file in memory
            </button>
          </div>
        )}

        {/* File Manifest List */}
        {manifest.length > 0 && (
          <div className="space-y-3 mb-6">
            <div className="flex items-center justify-between px-1 mb-2">
              <h3 className="text-sm font-bold text-gray-700 uppercase tracking-wider">
                Available Files ({manifest.length})
              </h3>
              <div className="flex items-center gap-2">
                {/* Save to Folder button — only shown on Chromium desktop */}
                {supportsDirectoryPicker && (
                  downloadDirectoryName ? (
                    // Active folder badge: shows folder name + clear button
                    <div className="flex items-center gap-1 text-xs font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-1.5 rounded-lg">
                      <FiFolder className="w-3 h-3 flex-shrink-0" />
                      <span className="truncate max-w-[90px]" title={downloadDirectoryName}>{downloadDirectoryName}</span>
                      <button
                        onClick={clearDownloadDirectory}
                        title="Clear download folder — use browser downloads"
                        disabled={downloadingIndex !== null}
                        className="ml-0.5 text-emerald-500 hover:text-red-500 transition-colors"
                        aria-label="Clear download folder"
                      >
                        <FiX className="w-3 h-3" />
                      </button>
                    </div>
                  ) : (
                    // Prompt to choose a folder
                    <button
                      onClick={handleSetFolder}
                      title="Choose a writable folder for verified files"
                      disabled={downloadingIndex !== null}
                      className="flex items-center gap-1 text-xs font-bold text-purple-600 hover:text-purple-800 bg-purple-50 hover:bg-purple-100 border border-purple-200 px-2.5 py-1.5 rounded-lg transition-colors"
                    >
                      <FiFolder className="w-3 h-3" />
                      Save to Folder
                    </button>
                  )
                )}
                {manifest.length > 1 && (
                  <button
                    onClick={handleDownloadAll}
                    disabled={!isPeerConnected || downloadQueue.length > 0 || (statusKind === 'cancelled' && downloadingIndex !== null)}
                    className="text-xs font-bold text-blue-600 hover:text-blue-800 bg-blue-50 px-3 py-1.5 rounded-lg transition-colors disabled:opacity-50"
                  >
                    {allDownloaded ? 'Download All Again' : 'Download All'}
                  </button>
                )}
              </div>
            </div>

            {downloadDirectoryName && <p className="text-xs text-amber-800">Files with matching names in the selected folder may be replaced. Choose an empty folder to avoid overwriting files.</p>}
            <ul className="space-y-2 max-h-64 overflow-y-auto pr-1">
              {manifest.map((file) => {
                const isDownloading = downloadingIndex === file.index;
                const isDownloaded = downloadedIds.has(file.id);
                const isBusy = downloadingIndex !== null; // someone else is downloading

                return (
                  <li key={file.id} className="p-3 bg-gray-50 rounded-xl border border-gray-100">
                    <div className="flex items-center gap-3">
                      <div className="p-2 bg-blue-100 rounded-lg flex-shrink-0">
                        <FiFile className="w-5 h-5 text-blue-500" />
                      </div>
                      
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-semibold text-gray-700 truncate">{file.name}</p>
                        <p className="text-xs text-gray-400">{formatBytes(file.size)}</p>
                      </div>
                      
                      <div className="flex-shrink-0 ml-2">
                        {isDownloading ? (
                          // Actively downloading — show progress + cancel button
                          <div className="flex items-center gap-2">
                            <div className="text-xs font-bold text-blue-600 bg-blue-50 px-2.5 py-1.5 rounded-lg">
                              {progress}%
                            </div>
                            <button
                              onClick={cancelTransfer}
                              title="Cancel this download"
                              aria-label={`Cancel download of ${file.name}`}
                              className="p-1.5 rounded-lg bg-red-50 text-red-400 hover:bg-red-100 hover:text-red-600 border border-red-200 transition-all active:scale-95"
                            >
                              <FiX className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ) : downloadQueue.includes(file.index) ? (
                          // File is in the local download queue — waiting its turn
                          <div className="flex items-center gap-1 text-xs font-semibold text-amber-600 bg-amber-50 border border-amber-200 px-2.5 py-1.5 rounded-lg">
                            <FiClock className="w-3 h-3" />
                            In queue
                          </div>
                        ) : isDownloaded ? (
                          <button
                            onClick={() => requestFromUI(file.index)}
                            aria-label={`Download ${file.name} again`}
                            disabled={isBusy || !isPeerConnected || pendingRequestIndex === file.index}
                            className={`flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold transition-all shadow-sm border ${
                              isBusy
                                ? 'bg-gray-100 text-gray-400 border-gray-200 cursor-not-allowed'
                                : 'bg-green-50 text-green-700 hover:bg-green-100 border-green-200 hover:shadow active:scale-95'
                            }`}
                          >
                            <FiDownload className="w-3.5 h-3.5" />
                            Again
                          </button>
                        ) : (
                          <button
                            onClick={() => {
                              if (isBusy) {
                                // A transfer is in progress: add to queue instead
                                if (!downloadQueue.includes(file.index)) {
                                  setDownloadQueue(prev => [...prev, file.index]);
                                  sendQueueSignal(file.index);
                                }
                              } else {
                                requestFromUI(file.index);
                              }
                            }}
                            aria-label={`${isBusy ? 'Queue' : 'Download'} ${file.name}`}
                            disabled={!isPeerConnected || pendingRequestIndex === file.index || (statusKind === 'cancelled' && isBusy)}
                            className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold transition-all shadow-sm bg-blue-600 text-white hover:bg-blue-700 hover:shadow active:scale-95 disabled:opacity-50 disabled:pointer-events-none"
                          >
                            <FiDownload className="w-3.5 h-3.5" />
                            Get
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Individual Progress Bar */}
                    {isDownloading && (
                      <div className="mt-3">
                        <TransferStats
                          progress={progress}
                          label={`Downloading ${file.name}`}
                          isPaused={isPaused}
                          speedBytesPerSec={speedBytesPerSec}
                          etaSeconds={etaSeconds}
                          isTransferring={true}
                          color="blue"
                        />
                      </div>
                    )}
                    <ChecksumStatus progress={checksumProgresses[file.id]} name={file.name} />
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {manifest.length === 0 && ['waiting', 'ready', 'connecting', 'idle'].includes(statusKind) && (
          <div className="text-center py-8 text-gray-400 text-sm">
            Waiting for sender to share files...
          </div>
        )}

        {/* Security notice */}
        <div className="mt-8 pt-4 border-t border-gray-100 flex flex-col items-center justify-center gap-1.5 text-sm text-gray-600 font-medium text-center">
          <div className="flex items-center justify-center gap-2">
            <FiShield className="w-4 h-4 text-emerald-600 flex-shrink-0" />
            <span>File data uses encrypted WebRTC transport. Peer identity is not independently verified.</span>
          </div>
          <div className="text-xs text-gray-500 font-normal">
            💡 <strong>Pro Tip:</strong> The same local network may improve speed. Browser storage and free disk space determine file size limits.
          </div>
        </div>
      </div>
    </div>
  );
}
