'use client';

import { useEffect, useRef } from 'react';
import Link from 'next/link';
import TransferStatus from '@/components/TransferStatus';
import ProgressBar from '@/components/ProgressBar';
import TransferPath from '@/components/TransferPath';
import FileUpload from '@/components/FileUpload';
import FileDownload from '@/components/FileDownload';
import { formatFileSize, formatTransferAmount } from '@/lib/peer/transferRate';
import InviteCode from '@/components/InviteCode';
import { usePeerLinkContext } from '@/context/PeerLinkContext';
import toast from 'react-hot-toast';
import {
  FiPause, FiPlay, FiShield, FiX, FiShare2, FiFile, FiCheck,
  FiPlusCircle, FiClock, FiZap, FiLock, FiSliders, FiDownloadCloud,
  FiLayers, FiRefreshCw, FiUserX,
} from 'react-icons/fi';



// Homepage-only signal for search engines; this is the canonical public origin.
const siteNameJson = JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'WebSite',
  name: 'PeerLink',
  url: 'https://p2p-peer-link.vercel.app/',
}).replace(/</g, '\\u003c');

const FEATURES = [
  {
    icon: FiLayers,
    title: 'Multi-File & Folder Sharing',
    description:
      'Select multiple files or a folder. Files are listed individually by name; duplicate names must be renamed and manifest limits apply.',
    gradient: 'from-blue-500 to-cyan-500',
    bg: 'bg-blue-50',
    border: 'border-blue-100',
    text: 'text-blue-700',
  },
  {
    icon: FiSliders,
    title: 'Selective On-Demand Downloads',
    description:
      'The receiver sees a full file manifest before downloading anything. Pick individual files or hit "Download All" to queue everything — you stay in control.',
    gradient: 'from-indigo-500 to-blue-500',
    bg: 'bg-indigo-50',
    border: 'border-indigo-100',
    text: 'text-indigo-700',
  },
  {
    icon: FiLock,
    title: 'Encrypted WebRTC Transport',
    description:
      'File data travels over an encrypted WebRTC channel. Keep invites private and verify the person you are sharing with; PeerLink does not independently authenticate peer identity.',
    gradient: 'from-violet-500 to-indigo-500',
    bg: 'bg-violet-50',
    border: 'border-violet-100',
    text: 'text-violet-700',
  },
  {
    icon: FiZap,
    title: 'Disk-Backed Downloads',
    description:
      'Where supported, downloads are staged in browser disk storage in bounded chunks. Browser quotas, free disk space and memory limits still apply; small files can use RAM.',
    gradient: 'from-sky-500 to-blue-600',
    bg: 'bg-sky-50',
    border: 'border-sky-100',
    text: 'text-sky-700',
  },
  {
    icon: FiDownloadCloud,
    title: 'Pause, Resume & Cancel',
    description:
      'Pause sending or cancel a file transfer. Cancellation stops automatic downloads; explicitly choose a file to start again.',
    gradient: 'from-blue-600 to-violet-500',
    bg: 'bg-blue-50',
    border: 'border-blue-100',
    text: 'text-blue-700',
  },
  {
    icon: FiRefreshCw,
    title: 'Resilient Error Recovery',
    description:
      'Temporary network interruptions can resume verified disk checkpoints while the original sender tab and files remain available. Reconnection attempts are bounded.',
    gradient: 'from-cyan-500 to-indigo-500',
    bg: 'bg-cyan-50',
    border: 'border-cyan-100',
    text: 'text-cyan-700',
  },
];

export default function Home() {
  // ── All state & hooks live in PeerLinkContext (never unmounts on navigation) ──
  const {
    sender,
    selectedFiles,
    setSelectedFiles,
    isSharing,
    setActiveTab,
    activeTab,
    handleFilesSelected,
    handleShare,
    handleCancelShare,
    handleAddMoreFiles: handleAddMoreFilesCtx,
    handleDisconnectPeer,
    handleKickAndRefresh,
  } = usePeerLinkContext();

  // DOM ref for the hidden file-input — stays local; it refs a DOM node that
  // only exists while this component is mounted, so it cannot live in context.
  const addMoreInputRef = useRef<HTMLInputElement>(null);
  const addFolderInputRef = useRef<HTMLInputElement>(null);

  // URL query-param handling (e.g. ?error=...&tab=download from the /d/ redirect).
  // NOTE: No disconnect() cleanup return — that would kill the transfer on nav!
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const searchParams = new URLSearchParams(window.location.search);
    const errorMsg = searchParams.get('error');
    const tab = searchParams.get('tab');
    if (errorMsg) {
      toast.error(decodeURIComponent(errorMsg), { duration: 4000 });
      window.history.replaceState({}, '', window.location.pathname);
    }
    if (tab === 'download') setActiveTab('download');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const removeFile = (index: number) =>
    setSelectedFiles((prev) => prev.filter((_, i) => i !== index));

  const handleAddMoreFiles = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    handleAddMoreFilesCtx(files);
    e.target.value = '';
  };

  const handleDownload = (code: string) => { window.location.href = `/d/${code}`; };

  const isSendingDone = sender.statusKind === 'complete';

  return (
    <div id="transfer" className="min-h-screen bg-[#eef2ff] font-sans">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: siteNameJson }} />

      {/* ── Hero ────────────────────────────────────────────────────────────── */}
      <div className="relative overflow-hidden bg-gradient-to-b from-[#1e3a8a] via-[#1d4ed8] to-[#eef2ff] pt-16 pb-72 px-4 text-center">
        <div className="pointer-events-none absolute -top-20 -left-20 w-96 h-96 rounded-full bg-white/5 blur-3xl" />
        <div className="pointer-events-none absolute bottom-0 right-0 w-80 h-80 rounded-full bg-sky-300/10 blur-3xl" />
        <p className="text-blue-200 text-xs font-semibold tracking-widest uppercase mb-3">
          Cross-device File Sharing
        </p>
        <h1 className="text-5xl sm:text-6xl font-black tracking-tight text-white">
          PeerLink
        </h1>
        <p className="mt-4 text-blue-100/90 text-lg font-medium max-w-md mx-auto leading-relaxed">
          Share files through an encrypted WebRTC channel — without uploading them to a cloud file store.
        </p>
        <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
          {['🔒 Encrypted transport', '💾 Disk-backed downloads', '📂 Multiple files'].map(b => (
            <span key={b} className="px-4 py-1.5 rounded-full bg-white/10 border border-white/20 text-white text-sm font-medium">
              {b}
            </span>
          ))}
        </div>
      </div>

      {/* ── App Card ────────────────────────────────────────────────────────── */}
      <div className="relative z-10 -mt-52 mx-auto w-full max-w-xl px-4">
        <div className="bg-white rounded-3xl shadow-2xl border border-blue-100/80 overflow-hidden">

          <div className="flex border-b border-gray-100">
            {(['upload', 'download'] as const).map((tab) => (
              <button key={tab} id={`tab-${tab}`}
                className={`flex-1 px-5 py-4 font-semibold text-base transition-colors ${activeTab === tab
                  ? 'text-blue-600 border-b-2 border-blue-600 bg-blue-50/40'
                  : 'text-gray-400 hover:text-gray-700 hover:bg-gray-50/50'}`}
                onClick={() => setActiveTab(tab)} aria-pressed={activeTab === tab}>
                {tab === 'upload' ? '📤 Share Files' : '📥 Receive Files'}
              </button>
            ))}
          </div>

          <div className="p-6 sm:p-8">
            {activeTab === 'upload' ? (
              <div className="space-y-4">
                {!isSharing && (
                  <>
                    <FileUpload onFilesSelected={handleFilesSelected} disabled={false} />
                    {sender.statusKind === 'error' && <TransferStatus kind={sender.statusKind} message={sender.status} />}
                    {selectedFiles.length > 0 && (
                      <div className="space-y-2">
                        <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide">
                          {selectedFiles.length} file{selectedFiles.length > 1 ? 's' : ''} queued &nbsp;·&nbsp;
                          {formatFileSize(selectedFiles.reduce((a, f) => a + f.size, 0))} total
                        </p>
                        <ul className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                          {selectedFiles.map((file, i) => (
                            <li key={`${file.name}-${file.size}-${i}`}
                              className="flex items-center gap-3 px-3 py-2 bg-blue-50/50 rounded-xl border border-blue-100">
                              <div className="p-1.5 bg-blue-100 rounded-lg flex-shrink-0">
                                <FiFile className="w-4 h-4 text-blue-500" />
                              </div>
                              <div className="flex-1 min-w-0">
                                <p className="text-sm font-medium text-gray-700 truncate">{file.name}</p>
                                <p className="text-xs text-gray-400">{formatFileSize(file.size)}</p>
                              </div>
                              <button id={`remove-file-${i}`} onClick={() => removeFile(i)} aria-label={`Remove ${file.name}`}
                                className="p-1 rounded-lg hover:bg-red-50 text-gray-400 hover:text-red-400 transition-colors">
                                <FiX className="w-4 h-4" />
                              </button>
                            </li>
                          ))}
                        </ul>
                        <button id="btn-generate-share" onClick={handleShare}
                          className="w-full flex items-center justify-center gap-2 py-3 px-4 rounded-xl font-semibold text-white bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 transition-all shadow-md hover:shadow-lg active:scale-[.98]">
                          <FiShare2 className="w-4 h-4" />
                          Generate Link &amp; Share
                        </button>
                      </div>
                    )}
                  </>
                )}

                {isSharing && (
                  <div className="space-y-4">
                    <TransferStatus kind={sender.statusKind} message={sender.status}
                      retry={sender.canRetryConnection ? sender.retryConnection : undefined} />
                    {sender.isPeerConnected && sender.connectionPath && (
                      <p className="text-xs text-gray-600">Connection: {sender.connectionPath === 'relay' ? 'TURN relay' : 'Direct (P2P)'}</p>
                    )}

                    {Object.keys(sender.fileProgresses).length > 0 && (
                      <ul className="space-y-2">
                        {selectedFiles.map((file, i) => (
                          <li key={`${file.name}-${i}`} className="px-3 py-2 bg-blue-50/50 rounded-xl border border-blue-100">
                            <div className="flex items-center justify-between mb-1">
                              <p className="text-xs font-medium text-gray-600 truncate max-w-[70%]">{file.name}</p>
                              <span className="text-xs">
                                {sender.completedFiles.has(i) ? (
                                  <span className="flex items-center gap-1 text-emerald-600 font-bold"><FiCheck className="w-3.5 h-3.5" /> Sent</span>
                                ) : sender.queuedFiles.has(i) ? (
                                  <span className="flex items-center gap-1 text-amber-600 font-semibold"><FiClock className="w-3 h-3" /> Next requested</span>
                                ) : (
                                  <span className="text-gray-400">{sender.fileProgresses[i] ?? 0}% sent</span>
                                )}
                              </span>
                            </div>
                            <p className="text-xs text-gray-600 mb-1">{formatTransferAmount(sender.fileBytes[i] ?? 0, file.size)}</p>
                            <ProgressBar progress={sender.fileProgresses[i] ?? 0} label={`Sending ${file.name}`}
                              paused={sender.isPaused && !sender.completedFiles.has(i)} trackClass="h-1.5 bg-gray-200"
                              barClass={sender.completedFiles.has(i) ? 'bg-emerald-500' : sender.queuedFiles.has(i) ? 'bg-amber-400' : 'bg-blue-500'} />
                          </li>
                        ))}
                      </ul>
                    )}

                    {!sender.isPeerConnected && <InviteCode port={sender.code} />}

                    {!isSendingDone && sender.isStreaming && (
                      <div className="flex gap-2 mt-4">
                        <button onClick={sender.isPaused ? sender.resume : sender.pause}
                          className={`flex-1 py-3 px-4 rounded-xl font-bold flex justify-center items-center gap-2 transition-all shadow-sm
                            ${sender.isPaused ? 'bg-emerald-500 text-white hover:bg-emerald-600' : 'bg-yellow-100 text-yellow-700 hover:bg-yellow-200'}`}>
                          {sender.isPaused ? <FiPlay className="w-5 h-5" /> : <FiPause className="w-5 h-5" />}
                          {sender.isPaused ? 'Resume' : 'Pause'}
                        </button>
                        <button onClick={sender.cancelTransfer}
                          className="flex-1 py-3 px-4 rounded-xl font-bold flex justify-center items-center gap-2 transition-all shadow-sm bg-red-50 text-red-500 hover:bg-red-100 border border-red-200 active:scale-95">
                          <FiX className="w-5 h-5" /> Cancel
                        </button>
                      </div>
                    )}

                    {sender.isPeerConnected && (
                      <>
                        <input ref={addMoreInputRef} type="file" multiple className="hidden" onChange={handleAddMoreFiles} />
                        <button onClick={() => addMoreInputRef.current?.click()}
                          className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl text-sm font-semibold text-blue-600 bg-blue-50 hover:bg-blue-100 border border-blue-200 transition-all active:scale-[.98]">
                          <FiPlusCircle className="w-4 h-4" /> + Add More Files
                        </button>

                        <input ref={addFolderInputRef} type="file" {...{ webkitdirectory: 'true' }} multiple className="hidden" onChange={handleAddMoreFiles} />
                        <button onClick={() => addFolderInputRef.current?.click()} disabled={sender.isStreaming}
                          className="w-full py-2.5 px-4 rounded-xl text-sm font-semibold text-blue-600 bg-blue-50 hover:bg-blue-100 border border-blue-200 disabled:opacity-50">
                          Add Folder
                        </button>

                        {/* ── Peer control strip ────────────────────────────── */}
                        <div className="flex gap-2">
                          <button
                            id="btn-disconnect-peer"
                            onClick={handleDisconnectPeer}
                            title="Disconnect this receiver. Your files stay staged — the next receiver can join using the same code."
                            className="flex-1 py-2.5 px-3 rounded-xl font-semibold text-sm flex justify-center items-center gap-2 bg-orange-50 text-orange-600 hover:bg-orange-100 border border-orange-200 transition-all active:scale-[.98]"
                          >
                            <FiUserX className="w-4 h-4" /> Disconnect Peer
                          </button>
                          <button
                            id="btn-kick-refresh"
                            onClick={handleKickAndRefresh}
                            title="Disconnect this receiver AND generate a new room code. They cannot rejoin. Your files stay staged."
                            className="flex-1 py-2.5 px-3 rounded-xl font-semibold text-sm flex justify-center items-center gap-2 bg-red-50 text-red-500 hover:bg-red-100 border border-red-200 transition-all active:scale-[.98]"
                          >
                            <FiRefreshCw className="w-4 h-4" /> Kick &amp; New Code
                          </button>
                        </div>
                      </>
                    )}

                    <button id="btn-cancel" onClick={handleCancelShare}
                      className="text-red-400 text-xs hover:underline w-full text-center">
                      Cancel &amp; Start Over
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div>
                <FileDownload onDownload={(code) => handleDownload(code)} isDownloading={false} />
              </div>
            )}
          </div>

          {/* Card Footer */}
          <div className="px-6 py-4 bg-blue-50/60 border-t border-blue-100 flex flex-col items-center gap-1 text-center">
            <div className="flex items-center gap-2 text-sm text-blue-900 font-medium">
              <FiShield className="w-4 h-4 text-emerald-600 flex-shrink-0" />
              <span>Encrypted WebRTC transport · Share invites only with people you trust</span>
            </div>
            <p className="text-xs text-blue-600/70 font-normal">
              💡 <strong>Pro Tip:</strong> The same local network may improve transfer speed.
            </p>
          </div>
        </div>
      </div>


      {!isSharing && (
        <aside className="mx-auto mt-6 max-w-xl px-4" aria-label="PeerLink native apps">
          <div className="rounded-2xl border border-blue-200 bg-white p-5 shadow-sm sm:flex sm:items-center sm:gap-4">
            <div className="flex-1">
              <h2 className="font-bold text-gray-900">A smoother experience with the PeerLink app</h2>
              <p className="mt-1 text-sm leading-relaxed text-gray-600">
                Download for macOS, Windows or Android. Native apps avoid browser-tab throttling, though device and network limits still apply.
              </p>
            </div>
            <Link href="/downloads" className="mt-3 inline-flex shrink-0 items-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-700 sm:mt-0">
              <FiDownloadCloud aria-hidden="true" /> Get the app
            </Link>
          </div>
        </aside>
      )}

      {/* ── P2P Diagram ──────────────────────────────────────────────────── */}
      <div className="mx-auto max-w-3xl px-4 sm:px-6 pt-14 pb-2">
        <div className="bg-white rounded-3xl shadow-md border border-blue-100 overflow-hidden">
          <div className="px-6 pt-8 pb-2 text-center">
            <p className="text-blue-500 font-semibold text-xs tracking-widest uppercase mb-2">How it works</p>
            <h2 className="text-xl sm:text-2xl font-black text-gray-900 tracking-tight">
              How PeerLink connects your devices
            </h2>
            <p className="mt-2 text-gray-500 text-sm max-w-md mx-auto leading-relaxed">
              The signaling backend connects devices; it does not receive file payloads.
            </p>
          </div>
          <div className="px-4 pb-6 pt-4">
            <TransferPath />
          </div>
        </div>
      </div>

      {/* ── Features Section ────────────────────────────────────────────────── */}
      <div className="mx-auto max-w-5xl px-4 sm:px-6 pt-24 pb-32">
        <div className="text-center mb-14">
          <p className="text-blue-500 font-semibold text-xs tracking-widest uppercase mb-3">Why PeerLink?</p>
          <h2 className="text-3xl sm:text-4xl font-black text-gray-900 tracking-tight">
            Everything you need. Nothing you don&apos;t.
          </h2>
          <p className="mt-3 text-gray-500 text-base sm:text-lg max-w-xl mx-auto leading-relaxed">
            Built on WebRTC, designed to avoid cloud file storage. Browser and network limits apply.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
          {FEATURES.map((feature) => {
            const Icon = feature.icon;
            return (
              <div key={feature.title}
                className={`rounded-2xl p-6 ${feature.bg} border ${feature.border} hover:shadow-lg hover:-translate-y-0.5 transition-all duration-200 cursor-default`}>
                <div className={`inline-flex p-3 rounded-xl bg-gradient-to-br ${feature.gradient} text-white shadow-sm mb-4`}>
                  <Icon className="w-5 h-5" />
                </div>
                <h3 className={`text-sm font-bold ${feature.text} mb-1.5`}>{feature.title}</h3>
                <p className="text-gray-600 text-sm leading-relaxed">{feature.description}</p>
              </div>
            );
          })}
        </div>

        {/* Trust strip */}
        <div className="mt-16 flex flex-wrap items-center justify-center gap-8 text-sm text-gray-400 font-medium">
          {[
            { e: '🔒', l: 'Encrypted WebRTC transport' },
            { e: '🌐', l: 'Source on GitHub' },
            { e: '✓', l: 'Verified file integrity' },
            { e: '💾', l: 'Disk-backed transfers' },
          ].map(item => (
            <div key={item.l} className="flex items-center gap-2">
              <span>{item.e}</span><span>{item.l}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
