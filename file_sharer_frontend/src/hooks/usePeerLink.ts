import { useState, useRef, useCallback, useEffect } from 'react';
import toast from 'react-hot-toast';
import { generateCode, isRoomCode } from '@/lib/roomCode';
import { signalingUrl } from '@/lib/publicConfig';
export { generateCode } from '@/lib/roomCode';

type Role = 'sender' | 'receiver';

interface UsePeerLinkProps {
  role: Role;
  code?: string;
}

// How long a 'disconnected' RTCPeerConnection state is given to self-heal (e.g.
// Wi-Fi roaming, a brief mobile-data handoff) before being treated as actually
// gone. STUN-only connectivity (see ICE_SERVERS below) can take a while to
// re-establish after a real network change, so this errs toward patience over
// fast failure — a false "connection lost" is far more disruptive mid-transfer
// than a few extra seconds of a stalled progress bar.
const DISCONNECT_GRACE_MS = 15000;

// Mirrors the absolute connection-expiry enforced server-side
// (SignalingHandler.java's 5-minute WebSocket cleanup): if no WebRTC
// connection has taken over by then, the server force-closes the sender's
// signaling socket and releases the room code, regardless of activity. Kept
// as a duplicated constant rather than fetched from the server — it's fixed
// and rarely changed, so a round trip just to read it isn't worth it — but
// the two MUST be kept in sync by hand if that server-side value ever changes.
const ROOM_EXPIRY_SECONDS = 5 * 60;

// STUN alone only works when at least one side's NAT allows a direct UDP path
// to be discovered and to stay open; it cannot relay traffic when that's not
// possible (symmetric NAT, some corporate/mobile carrier networks) and doesn't
// help if a NAT silently drops an idle UDP binding mid-transfer. Configure a
// TURN server via these env vars to add a relay fallback for exactly those
// cases — optional and off by default so this keeps working with zero setup.
const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];
if (process.env.NEXT_PUBLIC_TURN_URL) {
  ICE_SERVERS.push({
    urls: process.env.NEXT_PUBLIC_TURN_URL,
    username: process.env.NEXT_PUBLIC_TURN_USERNAME,
    credential: process.env.NEXT_PUBLIC_TURN_CREDENTIAL,
  });
}

// ─── WebRTC Data Channels are E2E encrypted by default via DTLS ──────────────

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ReceivedFile {
  blob: Blob;
  filename: string;
  index: number;
  handledByStream?: boolean;
  cleanup?: () => void;
}

export interface FileManifestItem {
  index: number;
  name: string;
  size: number;
}

interface FileSystemWritableStreamLike {
  write(data: ArrayBuffer | Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(reason?: any): Promise<void>;
}

interface FileSystemHandleLike {
  createWritable(): Promise<FileSystemWritableStreamLike>;
  getFile(): Promise<File>;
}

interface WindowWithFilePicker extends Window {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    startIn?: 'desktop' | 'documents' | 'downloads' | 'music' | 'pictures' | 'videos';
  }) => Promise<FileSystemHandleLike>;
  showDirectoryPicker?: (options?: {
    mode?: 'read' | 'readwrite';
    startIn?: 'desktop' | 'documents' | 'downloads' | 'music' | 'pictures' | 'videos';
  }) => Promise<FileSystemDirectoryHandle>;
}

// ─── Hook ────────────────────────────────────────────────────────────────────

export function usePeerLink({ role, code: initialCode }: UsePeerLinkProps) {
  const [code, setCode] = useState<string | null>(initialCode || null);
  const [status, setStatus] = useState<string>('Idle');

  // Single file progress tracker (tracks whatever is currently streaming)
  const [progress, setProgress] = useState<number>(0);

  // Per-file sender progress tracking
  const [fileProgresses, setFileProgresses] = useState<Record<number, number>>({});

  const [isPaused, setIsPaused] = useState(false);
  const [speedBytesPerSec, setSpeedBytesPerSec] = useState<number>(0);
  const [etaSeconds, setEtaSeconds] = useState<number | null>(null);

  // True once the data channel is open; only goes false on a real (non-recovered) disconnect
  const [isPeerConnected, setIsPeerConnected] = useState(false);

  // Sender-only: seconds left before the server's absolute connection-expiry
  // timer (ROOM_EXPIRY_SECONDS) closes this room if no peer has connected by
  // then. null before a room exists and once a peer has actually connected.
  const [roomTimeRemaining, setRoomTimeRemaining] = useState<number | null>(null);

  // Pull / On-Demand specific state
  const [manifest, setManifest] = useState<FileManifestItem[]>([]);
  const manifestRef = useRef<FileManifestItem[]>([]);
  const [downloadingIndex, setDownloadingIndex] = useState<number | null>(null);
  const [isStreaming, setIsStreaming] = useState<boolean>(false);

  // Sender-side: track which file indices the receiver has queued (but not yet started)
  const [queuedFiles, setQueuedFiles] = useState<Set<number>>(new Set());
  const [completedFiles, setCompletedFiles] = useState<Set<number>>(new Set());

  // Auto-download trigger
  const [receivedFile, setReceivedFile] = useState<ReceivedFile | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const disconnectGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const roomTimerIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const codeRetriesRef = useRef(0); // sender: number of 'code_taken' retries for the current connect() call

  // Transfer control
  const pausedRef = useRef(false);
  const resumeResolverRef = useRef<(() => void) | null>(null);
  const cancelledRef = useRef(false);  // signals streamFile loop to abort
  const stagedFilesRef = useRef<File[]>([]);
  const currentlyStreamingRef = useRef<number | null>(null);
  // Synchronous mirror of downloadingIndex — the actual source of truth requestFile
  // uses to reserve a download slot. React state updates can lag behind an awaited
  // call by several renders; this ref cannot.
  const downloadingIndexRef = useRef<number | null>(null);

  // Speed tracking – rolling 3-second window
  // Each sample is [timestampMs, totalBytesTransferredAtThatMoment]
  const speedSamplesRef   = useRef<[number, number][]>([]);
  const speedIntervalRef  = useRef<ReturnType<typeof setInterval> | null>(null);
  // Last non-zero speed/ETA — used as a fallback when the current window reads 0
  const lastSpeedRef      = useRef<number>(0);
  const lastEtaRef        = useRef<number | null>(null);
  // Keep legacy refs so nothing else in the file needs changing
  const bytesAtLastTickRef = useRef<number>(0);
  const lastTickTimeRef    = useRef<number>(0);

  // Receive buffers (reset per file)
  const receiveBufferRef = useRef<ArrayBuffer[]>([]);
  const fileStreamRef = useRef<FileSystemWritableStreamLike | null>(null); // For File System Access API

  // Directory handle — set once via "Save to Folder", used for all subsequent downloads
  // so no per-file save dialog appears. Lives for the lifetime of the session; cleared
  // if the user revokes permission or clicks "× Clear Folder".
  const directoryHandleRef = useRef<FileSystemDirectoryHandle | null>(null);
  const [downloadDirectoryName, setDownloadDirectoryName] = useState<string | null>(null);
  
  // OPFS
  const opfsFileHandleRef = useRef<FileSystemHandleLike | null>(null);
  const opfsWritableRef = useRef<FileSystemWritableStreamLike | null>(null);
  const opfsWorkerRef = useRef<Worker | null>(null); // Safari path: writes go through a worker (see requestFile)

  const receivedSizeRef = useRef<number>(0);
  const expectedSizeRef = useRef<number>(0);
  const incomingFilenameRef = useRef<string>('download');
  const incomingFileIndexRef = useRef<number>(-1);
  const wakeLockRef = useRef<any>(null);

  // ── Directory Picker ────────────────────────────────────────────────────────

  /** Opens a folder selection dialog once. All downloads in this session then
   *  write directly into that folder without any further prompts. Returns true
   *  if the user selected a folder, false if they cancelled. */
  const setDownloadDirectory = useCallback(async (): Promise<boolean> => {
    const win = window as WindowWithFilePicker;
    if (!win.showDirectoryPicker) return false;
    try {
      const handle = await win.showDirectoryPicker({ mode: 'readwrite', startIn: 'downloads' });
      directoryHandleRef.current = handle;
      setDownloadDirectoryName(handle.name);
      return true;
    } catch {
      // User cancelled — leave any existing handle intact
      return false;
    }
  }, []);

  /** Clears the saved directory handle, reverting to per-file save dialogs. */
  const clearDownloadDirectory = useCallback(() => {
    directoryHandleRef.current = null;
    setDownloadDirectoryName(null);
  }, []);

  const requestWakeLock = useCallback(async () => {
    try {
      if ('wakeLock' in navigator) {
        wakeLockRef.current = await (navigator as any).wakeLock.request('screen');
      }
    } catch (err) {
      // Ignore wake lock errors
    }
  }, []);

  const releaseWakeLock = useCallback(async () => {
    if (wakeLockRef.current) {
      try {
        await wakeLockRef.current.release();
        wakeLockRef.current = null;
      } catch (err) {}
    }
  }, []);

  const terminateOpfsWorker = useCallback(() => {
    const worker = opfsWorkerRef.current;
    if (!worker) return;
    opfsWorkerRef.current = null;
    // Give the worker a chance to close its sync access handle before killing
    // it — terminate()-ing immediately can leave Safari's OPFS lock on the
    // file held indefinitely, which would hang a later attempt to reopen it.
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      worker.terminate();
    };
    worker.onmessage = finish;
    worker.onerror = finish;
    worker.postMessage({ type: 'abort' });
    setTimeout(finish, 2000);
  }, []);

  const removeOpfsFile = useCallback(async (name: string) => {
    if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.getDirectory) {
      try {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry(name);
      } catch {
        // Ignore — nothing to remove, or already gone
      }
    }
  }, []);

  // ── Pause / Resume ──────────────────────────────────────────────────────────

  const pause = useCallback(() => {
    pausedRef.current = true;
    setIsPaused(true);
    setStatus('Transfer paused');
    
    // Notify receiver
    if (dcRef.current?.readyState === 'open') {
      dcRef.current.send(JSON.stringify({ type: 'pause' }));
    }
  }, []);

  const resume = useCallback(() => {
    pausedRef.current = false;
    setIsPaused(false);
    if (resumeResolverRef.current) {
      resumeResolverRef.current();
      resumeResolverRef.current = null;
    }
    setStatus(currentlyStreamingRef.current !== null ? 'Resuming transfer...' : 'Ready for transfer.');
    
    // Notify receiver
    if (dcRef.current?.readyState === 'open') {
      dcRef.current.send(JSON.stringify({ type: 'resume' }));
    }
  }, []);

  const waitIfPaused = useCallback(async () => {
    if (!pausedRef.current) return;
    await new Promise<void>((resolve) => {
      resumeResolverRef.current = resolve;
    });
  }, []);

  // Cleanup old OPFS files on mount
  useEffect(() => {
    if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.getDirectory) {
      navigator.storage.getDirectory().then(async (root) => {
        try {
          const rootWithEntries = root as unknown as { entries?: () => AsyncIterable<[string, unknown]> };
          if (rootWithEntries.entries) {
            for await (const [name] of rootWithEntries.entries()) {
              await root.removeEntry(name, { recursive: true }).catch(() => {});
            }
          }
        } catch {
          // Ignore
        }
      }).catch(() => {});
    }
  }, []);

  // Re-acquire the screen wake lock when the tab regains visibility. Per spec,
  // a held Screen Wake Lock is unconditionally released the instant the
  // document becomes hidden and never auto-reacquires — with no listener for
  // this, a receiver whose screen locks or who switches away mid-download
  // would stay unprotected against OS-level backgrounding/throttling for the
  // rest of the transfer even after returning to the tab.
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && (isStreaming || downloadingIndex !== null)) {
        requestWakeLock();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [isStreaming, downloadingIndex, requestWakeLock]);

  // ── Signaling helpers ───────────────────────────────────────────────────────

  const sendSignalingMessage = useCallback((msg: object) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
    }
  }, []);

  const setupPeerConnection = useCallback((sessionCode: string) => {
    // A fresh negotiation (e.g. an automatic reconnect to the same still-alive
    // signaling room after the previous WebRTC connection died) always creates a
    // brand-new RTCPeerConnection/DataChannel here. Explicitly close out whatever
    // the previous attempt left behind first rather than silently orphaning it,
    // and reset both sides' per-transfer state — a connection that just went
    // dark mid-transfer never got the chance to run its own cancel/eof cleanup.
    if (pcRef.current) {
      try { pcRef.current.close(); } catch { /* already closed */ }
    }
    if (dcRef.current) {
      try { dcRef.current.close(); } catch { /* already closed */ }
    }
    if (disconnectGraceTimerRef.current) {
      clearTimeout(disconnectGraceTimerRef.current);
      disconnectGraceTimerRef.current = null;
    }

    // Sender side: without this, currentlyStreamingRef stays permanently
    // non-null, wedging every future request_file for that index forever.
    currentlyStreamingRef.current = null;
    setIsStreaming(false);

    // Receiver side: whatever was mid-download has an orphaned OPFS
    // writable/worker/RAM-buffer that will never get its 'eof' — release it
    // and clear the reservation, otherwise downloadingIndex stays stuck,
    // disabling every Get/Again button and stalling the download queue
    // forever even after the reconnect otherwise succeeds. (No-op on a normal
    // first connect, since nothing has started downloading yet.)
    if (speedIntervalRef.current) {
      clearInterval(speedIntervalRef.current);
      speedIntervalRef.current = null;
    }
    setSpeedBytesPerSec(0);
    setEtaSeconds(null);
    releaseWakeLock();
    if (fileStreamRef.current) {
      fileStreamRef.current.abort().catch(() => {});
      fileStreamRef.current = null;
    }
    let hadOrphanedOpfsFile = false;
    if (opfsWritableRef.current) {
      opfsWritableRef.current.abort().catch(() => {});
      opfsWritableRef.current = null;
      opfsFileHandleRef.current = null;
      hadOrphanedOpfsFile = true;
    }
    if (opfsWorkerRef.current) {
      terminateOpfsWorker();
      opfsFileHandleRef.current = null;
      hadOrphanedOpfsFile = true;
    }
    if (hadOrphanedOpfsFile) removeOpfsFile(incomingFilenameRef.current);
    receiveBufferRef.current = [];
    receivedSizeRef.current = 0;
    downloadingIndexRef.current = null;
    setDownloadingIndex(null);
    setProgress(0);

    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    pcRef.current = pc;

    pc.onicecandidate = (event) => {
      if (pcRef.current === pc && event.candidate) {
        sendSignalingMessage({ type: 'ice-candidate', code: sessionCode, role, payload: event.candidate.toJSON() });
      }
    };

    pc.onconnectionstatechange = () => {
      // Ignore events from a superseded connection (e.g. a delayed 'closed'
      // firing after disconnect() already tore this one down to start a new
      // session) — otherwise it can stomp the new, actually-connected session's
      // isPeerConnected/status right after it's established.
      if (pcRef.current !== pc) return;
      const state = pc.connectionState;

      if (state === 'connected') {
        // Covers both the initial connect and recovering from a 'disconnected' blip.
        if (disconnectGraceTimerRef.current) {
          clearTimeout(disconnectGraceTimerRef.current);
          disconnectGraceTimerRef.current = null;
        }
        setIsPeerConnected(true);
        setStatus(prev => (prev === 'Peer disconnected. Connection lost.' ? 'Peer connected! Ready for transfer.' : prev));
        return;
      }

      if (state === 'disconnected') {
        // WebRTC's "disconnected" state is frequently a transient blip (Wi-Fi
        // roaming, a brief packet-loss spike) that self-heals back to
        // 'connected' within seconds — it is NOT the same as 'failed'. Give it
        // a grace period before treating the peer as actually gone, so we don't
        // flash a scary error (and hide transfer controls) for a hiccup that
        // resolves on its own.
        //
        // Always clear and reschedule (rather than only scheduling when no
        // timer is pending) — a connection that flaps disconnected->connecting
        // ->disconnected is actively in the middle of recovering, and reusing
        // the ORIGINAL timer's deadline could declare it dead mid-recovery
        // just because it happened to sample as 'disconnected' again at that
        // stale mark.
        if (disconnectGraceTimerRef.current) {
          clearTimeout(disconnectGraceTimerRef.current);
        }
        disconnectGraceTimerRef.current = setTimeout(() => {
          disconnectGraceTimerRef.current = null;
          if (pcRef.current?.connectionState === 'disconnected') {
            setIsPeerConnected(false);
            setStatus('Peer disconnected. Connection lost.');
          }
        }, DISCONNECT_GRACE_MS);
        return;
      }

      if (state === 'failed' || state === 'closed') {
        if (disconnectGraceTimerRef.current) {
          clearTimeout(disconnectGraceTimerRef.current);
          disconnectGraceTimerRef.current = null;
        }
        setIsPeerConnected(false);
        setStatus('Peer disconnected. Connection lost.');
      }
      // 'connecting' / 'new': no status change — avoids clobbering more specific in-progress text
    };

    return pc;
  }, [role, sendSignalingMessage, releaseWakeLock, terminateOpfsWorker, removeOpfsFile]);

  // ── Speed ticker ─────────────────────────────────────────────────────────────
  //
  // Uses a 3-second rolling window of (timestamp, bytesTransferred) samples.
  // Each tick we:
  //   1. Push the latest sample into the window.
  //   2. Evict samples older than ROLLING_WINDOW_MS.
  //   3. Compute bytes-per-second across the surviving window.
  //   4. If the live window speed is 0 (network hiccup / backpressure pause),
  //      we fall back to the last *non-zero* speed and ETA so the UI never
  //      flashes blank for a few seconds mid-transfer.

  const ROLLING_WINDOW_MS = 3000;

  const startSpeedTicker = useCallback((getBytesTransferred: () => number, getTotal: () => number) => {
    // Reset all tracking state
    speedSamplesRef.current  = [];
    lastSpeedRef.current     = 0;
    lastEtaRef.current       = null;
    bytesAtLastTickRef.current = 0;   // legacy compat
    lastTickTimeRef.current    = Date.now();
    setProgress(0);
    setEtaSeconds(null);
    setSpeedBytesPerSec(0);

    if (speedIntervalRef.current) clearInterval(speedIntervalRef.current);

    speedIntervalRef.current = setInterval(() => {
      const now         = Date.now();
      const transferred = getBytesTransferred();
      const total       = getTotal();

      // 1. Add the latest sample
      speedSamplesRef.current.push([now, transferred]);

      // 2. Evict samples outside the rolling window
      const cutoff = now - ROLLING_WINDOW_MS;
      speedSamplesRef.current = speedSamplesRef.current.filter(([t]) => t >= cutoff);

      // 3. Compute speed over the surviving window
      let liveSpeed = 0;
      const samples = speedSamplesRef.current;
      if (samples.length >= 2) {
        const oldest  = samples[0];
        const newest  = samples[samples.length - 1];
        const elapsedMs = newest[0] - oldest[0];
        const bytesDelta = newest[1] - oldest[1];
        if (elapsedMs > 0 && bytesDelta >= 0) {
          liveSpeed = (bytesDelta / elapsedMs) * 1000; // bytes per second
        }
      }

      // 4. Persist the last *valid* (non-zero) speed and ETA as fallbacks
      const remaining = total - transferred;
      let liveEta: number | null = liveSpeed > 0 ? Math.ceil(remaining / liveSpeed) : null;

      if (liveSpeed > 0) {
        lastSpeedRef.current = liveSpeed;
        lastEtaRef.current   = liveEta;
      }

      // Emit: prefer live values; fall back to last known when live is 0
      const emittedSpeed = liveSpeed > 0 ? liveSpeed : lastSpeedRef.current;
      const emittedEta   = liveEta   !== null ? liveEta   : lastEtaRef.current;

      // Legacy compat refs (nothing else in this file reads them for speed calc)
      bytesAtLastTickRef.current = transferred;
      lastTickTimeRef.current    = now;

      setSpeedBytesPerSec(emittedSpeed);
      setEtaSeconds(emittedEta);

      if (total > 0) {
        setProgress(Math.round((transferred / total) * 100));
      }
    }, 1000);
  }, []);

  const stopSpeedTicker = useCallback(() => {
    if (speedIntervalRef.current) {
      clearInterval(speedIntervalRef.current);
      speedIntervalRef.current = null;
    }
    setSpeedBytesPerSec(0);
    setEtaSeconds(null);
  }, []);

  // ── Room expiry countdown (sender) ────────────────────────────────────────────
  // Purely informational — the server enforces the actual deadline independently
  // (SignalingHandler.java); this only surfaces it so the sender isn't caught off
  // guard by the room silently disappearing mid-wait.

  const startRoomTimer = useCallback(() => {
    if (roomTimerIntervalRef.current) clearInterval(roomTimerIntervalRef.current);
    const deadline = Date.now() + ROOM_EXPIRY_SECONDS * 1000;
    setRoomTimeRemaining(ROOM_EXPIRY_SECONDS);
    roomTimerIntervalRef.current = setInterval(() => {
      const secondsLeft = Math.max(0, Math.round((deadline - Date.now()) / 1000));
      setRoomTimeRemaining(secondsLeft);
      if (secondsLeft === 0 && roomTimerIntervalRef.current) {
        clearInterval(roomTimerIntervalRef.current);
        roomTimerIntervalRef.current = null;
      }
    }, 1000);
  }, []);

  const stopRoomTimer = useCallback(() => {
    if (roomTimerIntervalRef.current) {
      clearInterval(roomTimerIntervalRef.current);
      roomTimerIntervalRef.current = null;
    }
    setRoomTimeRemaining(null);
  }, []);

  // The deadline is moot the moment a peer actually connects — WebRTC has taken
  // over independently of the signaling room's remaining lifetime.
  useEffect(() => {
    if (isPeerConnected) stopRoomTimer();
  }, [isPeerConnected, stopRoomTimer]);

  // ── Stream Single File (Sender) ──────────────────────────────────────────────
  
  const streamFile = useCallback(async (index: number) => {
    const dc = dcRef.current;
    if (!dc || dc.readyState !== 'open') return;

    const file = stagedFilesRef.current[index];
    if (!file) return;

    cancelledRef.current = false;          // reset cancellation flag for this transfer
    // A stale pause from an earlier (cancelled/disconnected) session must never
    // carry over — otherwise this transfer would silently block forever inside
    // waitIfPaused() with no visible way to resume (pause/cancel UI is hidden
    // until progress > 0, which never happens while stuck here).
    pausedRef.current = false;
    setIsPaused(false);
    currentlyStreamingRef.current = index;
    setIsStreaming(true);
    setStatus(`Sending: ${file.name}...`);
    requestWakeLock();
    
    // Announce metadata
    dc.send(JSON.stringify({
      type: 'metadata',
      index: index,
      filename: file.name,
      size: file.size,
    }));

    const CHUNK_SIZE = 256 * 1024; // 256 KB
    const LOW_WATERMARK = 8 * 1024 * 1024; // 8 MB backpressure
    let offset = 0;
    let bytesSentRef = 0;
    let lastReportedPct = -1;

    startSpeedTicker(() => bytesSentRef, () => file.size);

    while (offset < file.size) {
      await waitIfPaused();

      // Abort if cancelled externally
      if (cancelledRef.current) {
        stopSpeedTicker();
        dc.send(JSON.stringify({ type: 'cancel', index }));
        currentlyStreamingRef.current = null;
        setIsStreaming(false);
        setStatus('Transfer cancelled.');
        setFileProgresses(prev => ({ ...prev, [index]: 0 }));
        return;
      }

      // Ensure we haven't been asked to stream a different file abruptly
      if (currentlyStreamingRef.current !== index) {
        stopSpeedTicker();
        return;
      }

      if (dc.bufferedAmount > LOW_WATERMARK) {
        await new Promise<void>((resolve) => {
          dc.bufferedAmountLowThreshold = LOW_WATERMARK / 2;
          dc.onbufferedamountlow = () => {
            dc.onbufferedamountlow = null;
            resolve();
          };
        });
      }

      let rawChunk: ArrayBuffer;
      try {
        const slice = file.slice(offset, offset + CHUNK_SIZE);
        rawChunk = await slice.arrayBuffer();
      } catch (err) {
        console.error('Error reading file chunk (file may have been deleted or modified):', err);
        stopSpeedTicker();
        dc.send(JSON.stringify({ type: 'cancel', index }));
        currentlyStreamingRef.current = null;
        setIsStreaming(false);
        setStatus('Error reading file. Transfer cancelled.');
        setFileProgresses(prev => ({ ...prev, [index]: 0 }));
        return;
      }

      let chunk: ArrayBuffer = rawChunk;

      try {
        dc.send(chunk);
      } catch (err) {
        // The data channel died mid-send (e.g. the underlying connection just
        // dropped) — without this, the loop would throw here and skip the
        // currentlyStreamingRef/isStreaming reset below, permanently wedging
        // this index so a reconnected receiver's request_file is silently
        // ignored forever (see the request_file re-entrancy guard above).
        console.error('Error sending chunk (data channel closed):', err);
        stopSpeedTicker();
        currentlyStreamingRef.current = null;
        setIsStreaming(false);
        setStatus('Connection lost while sending.');
        return;
      }
      offset += rawChunk.byteLength;
      bytesSentRef = offset;

      // Update per-file sender UI progress — only on an actual visible change,
      // rather than forcing a React re-render of the whole file list on every
      // single 256 KB chunk (1000+ times for a large file) for no visible
      // benefit, since the displayed percentage only changes ~100 times total.
      const filePct = Math.round((offset / file.size) * 100);
      if (filePct !== lastReportedPct) {
        lastReportedPct = filePct;
        setFileProgresses(prev => ({ ...prev, [index]: filePct }));
      }
    }

    stopSpeedTicker();
    releaseWakeLock();
    dc.send(JSON.stringify({ type: 'eof', index }));
    setCompletedFiles(prev => new Set(prev).add(index));
    currentlyStreamingRef.current = null;
    setIsStreaming(false);
    setStatus(`Waiting for peer to request a file...`);
  }, [waitIfPaused, startSpeedTicker, stopSpeedTicker]);

  // ── Data Channel setup ──────────────────────────────────────────────────────

  const setupDataChannel = useCallback((dc: RTCDataChannel) => {
    dc.binaryType = 'arraybuffer';
    
    dc.onopen = () => {
      if (dcRef.current !== dc) return;
      setStatus('Peer connected! Ready for transfer.');
      setIsPeerConnected(true);

      // If Sender opens DC, automatically push the manifest
      if (role === 'sender' && stagedFilesRef.current.length > 0) {
        const manifestPayload = stagedFilesRef.current.map((f, i) => ({
          index: i, name: f.name, size: f.size
        }));
        dc.send(JSON.stringify({ type: 'file_manifest', manifest: manifestPayload }));
      }
    };

    dc.onmessage = async (event) => {
      if (dcRef.current !== dc) return;
      if (typeof event.data === 'string') {
        const msg = JSON.parse(event.data);

        // -- Receiver handling --
        if (msg.type === 'file_manifest') {
          manifestRef.current = msg.manifest;
          setManifest(msg.manifest);
          setStatus('Ready to download.');
        } 
        else if (msg.type === 'metadata') {
          // Defense-in-depth: only accept metadata for the file we actually
          // reserved via requestFile. A stray/duplicate 'metadata' for a
          // different index would otherwise silently repoint the shared
          // receive buffers/handles mid-transfer.
          if (downloadingIndexRef.current !== null && msg.index !== downloadingIndexRef.current) {
            console.warn(`Ignoring metadata for unexpected index ${msg.index} (expected ${downloadingIndexRef.current}).`);
            return;
          }
          incomingFileIndexRef.current = msg.index;
          incomingFilenameRef.current = msg.filename;
          expectedSizeRef.current = msg.size;
          receiveBufferRef.current = [];
          receivedSizeRef.current = 0;
          setDownloadingIndex(msg.index);
          setStatus(`Receiving: ${msg.filename}...`);
          
          startSpeedTicker(
            () => receivedSizeRef.current,
            () => expectedSizeRef.current
          );
        } 
        else if (msg.type === 'eof') {
          // Defense-in-depth: ignore an eof that doesn't match the transfer we
          // actually have in progress, rather than closing/finalizing the
          // wrong file's shared buffer/handle.
          if (msg.index !== incomingFileIndexRef.current) {
            console.warn(`Ignoring eof for unexpected index ${msg.index} (expected ${incomingFileIndexRef.current}).`);
            return;
          }
          stopSpeedTicker();
          releaseWakeLock();

          if (fileStreamRef.current) {
            await fileStreamRef.current.close();
            fileStreamRef.current = null;
            setReceivedFile({ blob: new Blob([]), filename: incomingFilenameRef.current, index: msg.index, handledByStream: true });
          } else if (opfsFileHandleRef.current && (opfsWritableRef.current || opfsWorkerRef.current)) {
            if (opfsWritableRef.current) {
              await opfsWritableRef.current.close();
              opfsWritableRef.current = null;
            } else if (opfsWorkerRef.current) {
              const worker = opfsWorkerRef.current;
              await new Promise<void>((resolve, reject) => {
                worker.onmessage = (e) => {
                  if (e.data?.type === 'closed') resolve();
                  else if (e.data?.type === 'error') reject(new Error(e.data.message));
                };
                worker.postMessage({ type: 'close' });
              });
              worker.terminate();
              opfsWorkerRef.current = null;
            }
            const file = await opfsFileHandleRef.current.getFile();
            const fileNameToRemove = incomingFilenameRef.current;
            const opfsCleanup = () => {
              if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.getDirectory) {
                navigator.storage.getDirectory().then(root => {
                  root.removeEntry(fileNameToRemove).catch(() => {});
                }).catch(() => {});
              }
            };
            setReceivedFile({ blob: file, filename: incomingFilenameRef.current, index: msg.index, handledByStream: false, cleanup: opfsCleanup });
            opfsFileHandleRef.current = null;
          } else {
            const blob = new Blob(receiveBufferRef.current);
            setReceivedFile({ blob, filename: incomingFilenameRef.current, index: msg.index, handledByStream: false });
            receiveBufferRef.current = [];
          }
          
          downloadingIndexRef.current = null;
          setDownloadingIndex(null);
          setStatus(`File received ✅`);
          setProgress(100);
        }
        else if (msg.type === 'pause') {
          setIsPaused(true);
          setStatus('Transfer paused by sender ⏸️');
        }
        else if (msg.type === 'resume') {
          setIsPaused(false);
          setStatus(incomingFileIndexRef.current !== -1 ? 'Resuming transfer...' : 'Ready to download.');
        }
        // cancel sent by the OTHER side
        else if (msg.type === 'cancel') {
          if (role === 'receiver') {
            // Ignore a stray/late cancel that doesn't refer to the transfer
            // we're actually receiving — otherwise it could wrongly tear down
            // a different, still-active download.
            if (msg.index !== incomingFileIndexRef.current) return;
            stopSpeedTicker();
            releaseWakeLock();
            // Peer (sender) cancelled — discard any partial data we received
            receiveBufferRef.current = [];
            receivedSizeRef.current = 0;
            if (fileStreamRef.current) {
              try { await fileStreamRef.current.abort(); } catch { /* ignore */ }
              fileStreamRef.current = null;
            }
            let hadOpfsFile = false;
            if (opfsWritableRef.current) {
              try { await opfsWritableRef.current.abort(); } catch { /* ignore */ }
              opfsWritableRef.current = null;
              opfsFileHandleRef.current = null;
              hadOpfsFile = true;
            }
            if (opfsWorkerRef.current) {
              terminateOpfsWorker();
              opfsFileHandleRef.current = null;
              hadOpfsFile = true;
            }
            // Delete the partial OPFS entry rather than leaving it orphaned —
            // an un-cleaned partial file with the same name can otherwise block
            // (or get silently reused by) a later attempt to download it again.
            if (hadOpfsFile) removeOpfsFile(incomingFilenameRef.current);
            downloadingIndexRef.current = null;
            setDownloadingIndex(null);
            setProgress(0);
            setStatus('Transfer cancelled by sender.');
          } else {
            // Ignore a stray/late cancel that doesn't refer to the file we're
            // actually streaming — otherwise it could wrongly abort a
            // different, newer transfer.
            if (msg.index !== currentlyStreamingRef.current) return;
            stopSpeedTicker();
            releaseWakeLock();
            // Peer (receiver) cancelled — stop our streaming loop
            cancelledRef.current = true;
            // If paused, unblock the pause-wait so the cancel check triggers immediately
            if (resumeResolverRef.current) {
              resumeResolverRef.current();
              resumeResolverRef.current = null;
            }
          }
        }
        // -- Sender handling --
        else if (msg.type === 'request_file' && role === 'sender') {
          // Defense-in-depth: with the receiver-side reservation in requestFile,
          // two overlapping request_file messages should never happen in normal
          // operation — but if one ever does, ignoring it (rather than clobbering
          // currentlyStreamingRef and silently orphaning the in-flight file) keeps
          // a stray message from wedging an active transfer.
          if (currentlyStreamingRef.current !== null) {
            console.warn(`Ignoring request_file for index ${msg.index}: index ${currentlyStreamingRef.current} is already streaming.`);
            return;
          }
          // Remove from queued set when the actual transfer begins
          setQueuedFiles(prev => {
            const next = new Set(prev);
            next.delete(msg.index);
            return next;
          });
          streamFile(msg.index);
        }
        else if (msg.type === 'queue_file' && role === 'sender') {
          // Receiver is signalling this file is in their local queue
          setQueuedFiles(prev => new Set(prev).add(msg.index));
        }

      } else {
        let chunk: ArrayBuffer = event.data;

        if (fileStreamRef.current) {
          await fileStreamRef.current.write(chunk);
          receivedSizeRef.current += chunk.byteLength;
        } else if (opfsWorkerRef.current) {
          const len = chunk.byteLength;
          opfsWorkerRef.current.postMessage({ type: 'write', chunk }, [chunk]);
          receivedSizeRef.current += len;
        } else if (opfsWritableRef.current) {
          await opfsWritableRef.current.write(chunk);
          receivedSizeRef.current += chunk.byteLength;
        } else {
          receiveBufferRef.current.push(chunk);
          receivedSizeRef.current += chunk.byteLength;
        }
      }
    };
  }, [role, streamFile, startSpeedTicker, stopSpeedTicker, releaseWakeLock, terminateOpfsWorker, removeOpfsFile]);

  // ── WebRTC negotiation ───────────────────────────────────────────────────────

  const initiateWebRTC = useCallback(async (sessionCode: string) => {
    const pc = setupPeerConnection(sessionCode);
    const dc = pc.createDataChannel('fileTransfer');
    dcRef.current = dc;
    setupDataChannel(dc);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    if (pcRef.current === pc) sendSignalingMessage({ type: 'offer', code: sessionCode, role, payload: offer });
  }, [role, sendSignalingMessage, setupDataChannel, setupPeerConnection]);

  const handleOffer = useCallback(async (offer: RTCSessionDescriptionInit, sessionCode: string) => {
    const pc = setupPeerConnection(sessionCode);
    pc.ondatachannel = (event) => {
      if (pcRef.current !== pc) {
        event.channel.close();
        return;
      }
      dcRef.current = event.channel;
      setupDataChannel(event.channel);
    };

    await pc.setRemoteDescription(new RTCSessionDescription(offer));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    if (pcRef.current === pc) sendSignalingMessage({ type: 'answer', code: sessionCode, role, payload: answer });
  }, [role, sendSignalingMessage, setupDataChannel, setupPeerConnection]);

  // ── Main connect ────────────────────────────────────────────────────────────

  const connect = useCallback(async (sessionCode: string) => {
    // A fresh connect() (e.g. an automatic reconnect after the WebRTC
    // connection died while the signaling room stayed alive) always opens a
    // new signaling WebSocket. Close out a previous one first rather than
    // leaving it open and orphaned — the wsRef.current !== ws guards on its
    // handlers already make this safe either way, but there's no reason to
    // keep two live sockets registered against the same room.
    const previousSocket = wsRef.current;
    wsRef.current = null;
    try { previousSocket?.close(); } catch { /* already closed */ }
    const previousPc = pcRef.current;
    const previousDc = dcRef.current;
    pcRef.current = null;
    dcRef.current = null;
    try { previousDc?.close(); } catch { /* already closed */ }
    try { previousPc?.close(); } catch { /* already closed */ }

    // Only display a sender's code after the backend confirms ownership.
    setCode(role === 'sender' ? null : sessionCode);
    stopRoomTimer();
    if (!isRoomCode(sessionCode)) {
      setStatus('Invalid invite code.');
      return;
    }
    setStatus('Connecting to signaling server...');
    setIsPeerConnected(false);
    codeRetriesRef.current = 0;

    let ws: WebSocket;
    try {
      ws = new WebSocket(signalingUrl());
    } catch {
      setStatus('Signaling configuration error.');
      return;
    }
    wsRef.current = ws;

    let connectionTimeout: ReturnType<typeof setTimeout> | undefined;
    let terminalStatus: string | null = null;
    let pendingCandidates: RTCIceCandidateInit[] = [];
    let signalingQueue = Promise.resolve();

    const fail = (message: string) => {
      terminalStatus = message;
      setStatus(message);
      if (role === 'sender') {
        setCode(null);
        stopRoomTimer();
      }
      if (connectionTimeout) clearTimeout(connectionTimeout);
      ws.close();
    };

    const addCandidate = async (candidate: RTCIceCandidateInit) => {
      const pc = pcRef.current;
      if (!pc?.remoteDescription) {
        if (pendingCandidates.length >= 100) throw new Error('Too many pending ICE candidates');
        pendingCandidates.push(candidate);
        return;
      }
      await pc.addIceCandidate(candidate);
    };

    const flushCandidates = async () => {
      const pc = pcRef.current;
      if (!pc?.remoteDescription) return;
      const candidates = pendingCandidates;
      pendingCandidates = [];
      for (const candidate of candidates) {
        if (wsRef.current !== ws || pcRef.current !== pc) return;
        await pc.addIceCandidate(candidate);
      }
    };

    ws.onopen = () => {
      // Ignore events from a superseded socket — e.g. React Strict Mode's
      // dev-only double-invoke of this effect (mount → cleanup → mount again)
      // closes the first WebSocket while it's still CONNECTING and immediately
      // opens a second one; without this guard, the first socket's later events
      // can still fire and clobber the real, healthy connection's state. Mirrors
      // the same pcRef.current !== pc guard already used for the PeerConnection.
      if (wsRef.current !== ws) return;
      setStatus('Connected. Registering room...');
      sendSignalingMessage({ type: 'join', code: sessionCode, role });
      connectionTimeout = setTimeout(() => {
        if (wsRef.current === ws && ws.readyState === WebSocket.OPEN) {
          fail(role === 'receiver' ? 'No peer found for this code.' : 'Room registration timed out.');
        }
      }, 10000);
    };

    const processMessage = async (event: MessageEvent) => {
      if (wsRef.current !== ws || terminalStatus) return;
      const msg = JSON.parse(event.data);
      if (msg.code !== sessionCode) return;

      if (role === 'sender') {
        if (msg.type === 'room_created') {
          if (connectionTimeout) clearTimeout(connectionTimeout);
          setCode(sessionCode);
          setStatus('Connected. Waiting for peer...');
          startRoomTimer();
        } else if (msg.type === 'code_taken') {
          // The room is not registered to this socket yet; a fresh code can be tried safely.
          if (codeRetriesRef.current >= 5) {
            fail('Could not find an available room code. Please try again.');
            return;
          }
          codeRetriesRef.current += 1;
          sessionCode = generateCode();
          sendSignalingMessage({ type: 'join', code: sessionCode, role });
        } else if (msg.type === 'join' && msg.role === 'receiver') {
          // ── Layer 2 guard: never disrupt an already-connected peer ──────────────
          // isPeerConnected is React state (can lag one render); dcRef.current
          // is a synchronous DOM property — checking both is belt-and-suspenders.
          if (dcRef.current?.readyState === 'open') {
            console.warn('[PeerLink] Ignoring duplicate join — already connected to a peer.');
            return;
          }
          // ── END GUARD ───────────────────────────────────────────────────────────
          setStatus('Receiver joined! Creating offer...');
          await initiateWebRTC(sessionCode);
        } else if (msg.type === 'answer') {
          await pcRef.current?.setRemoteDescription(new RTCSessionDescription(msg.payload));
          await flushCandidates();
        } else if (msg.type === 'ice-candidate' && msg.payload) {
          await addCandidate(msg.payload);
        }
      } else {
        // ── Layer 3: handle server rejection/control messages ────────────────────
        if (msg.type === 'room_not_found') {
          // Server confirmed no sender exists for this code — give instant feedback
          // instead of the previous 10-second silent wait.
          if (connectionTimeout) clearTimeout(connectionTimeout);
          fail('No peer found for this code.');
        } else if (msg.type === 'room_full') {
          // A receiver is already connected to this sender. PeerLink is strictly
          // 1-to-1 — only one receiver per room is ever allowed.
          if (connectionTimeout) clearTimeout(connectionTimeout);
          fail('This room is already in use.');
        } else if (msg.type === 'room_joined') {
          setStatus('Room joined. Waiting for offer...');
        } else if (msg.type === 'kicked') {
          terminalStatus = 'Disconnected by sender.';
          // ── Sender evicted us from the room ──────────────────────────────────
          // Close WebRTC cleanly, discard any in-progress download, and reset
          // to the code-entry screen. The sender may be re-using the same code
          // (new receiver can join shortly) or rotating to a new one entirely.
          if (connectionTimeout) clearTimeout(connectionTimeout);
          stopSpeedTicker();
          releaseWakeLock();
          // Tear down WebRTC gracefully
          try { dcRef.current?.close(); } catch { /* ignore */ }
          try { pcRef.current?.close(); } catch { /* ignore */ }
          dcRef.current = null;
          pcRef.current = null;
          if (disconnectGraceTimerRef.current) {
            clearTimeout(disconnectGraceTimerRef.current);
            disconnectGraceTimerRef.current = null;
          }
          // Discard any partial in-progress download (same cleanup as 'cancel')
          receiveBufferRef.current = [];
          receivedSizeRef.current = 0;
          if (fileStreamRef.current) {
            try { await fileStreamRef.current.abort(); } catch { /* ignore */ }
            fileStreamRef.current = null;
          }
          let hadOpfsKick = false;
          if (opfsWritableRef.current) {
            try { await opfsWritableRef.current.abort(); } catch { /* ignore */ }
            opfsWritableRef.current = null;
            opfsFileHandleRef.current = null;
            hadOpfsKick = true;
          }
          if (opfsWorkerRef.current) {
            terminateOpfsWorker();
            opfsFileHandleRef.current = null;
            hadOpfsKick = true;
          }
          if (hadOpfsKick) removeOpfsFile(incomingFilenameRef.current);
          downloadingIndexRef.current = null;
          setDownloadingIndex(null);
          setProgress(0);
          setIsPeerConnected(false);
          setManifest([]);
          manifestRef.current = [];
          fail('Disconnected by sender.');
          toast('Disconnected by the sender.', { icon: '🔌' });
        } else if (msg.type === 'offer') {
          if (connectionTimeout) clearTimeout(connectionTimeout);
          setStatus('Offer received. Connecting...');
          await handleOffer(msg.payload, sessionCode);
          await flushCandidates();
        } else if (msg.type === 'ice-candidate' && msg.payload) {
          await addCandidate(msg.payload);
        }
      }
    };

    ws.onmessage = (event) => {
      // Process negotiation sequentially and buffer ICE until SDP is installed.
      signalingQueue = signalingQueue.then(() => processMessage(event)).catch(() => {
        if (wsRef.current === ws && !terminalStatus) fail('WebRTC negotiation failed. Please retry.');
      });
    };

    ws.onerror = () => {
      if (wsRef.current !== ws) return;
      // Once the real P2P data channel is open, the signaling socket is no longer
      // load-bearing — an error on it now doesn't mean the transfer is broken.
      if (dcRef.current?.readyState === 'open') return;
      setStatus(prev => prev.includes('No peer found') ? prev : 'WebSocket error. Please retry.');
    };
    ws.onclose = (e) => {
      if (connectionTimeout) clearTimeout(connectionTimeout);
      if (wsRef.current !== ws || terminalStatus) return;
      // An already-open direct data channel survives signaling socket expiry.
      if (dcRef.current?.readyState === 'open') return;
      if (role === 'sender') {
        setCode(null);
        stopRoomTimer();
      }
      if (e.code === 1008) {
        setStatus(e.reason.includes('rate limit')
          ? 'Disconnected: Rate limit exceeded.'
          : e.reason.includes('capacity') ? 'Signaling server is at capacity.' : 'Signaling request rejected.');
      } else if (e.code === 1013) {
        setStatus('Signaling temporarily unavailable.');
      } else {
        setStatus('Disconnected.');
      }
    };
  }, [role, sendSignalingMessage, initiateWebRTC, handleOffer, startRoomTimer, stopRoomTimer,
    stopSpeedTicker, releaseWakeLock, terminateOpfsWorker, removeOpfsFile]);

  // ── Pull/On-Demand API ─────────────────────────────────────────────────────

  /** Sender saves files locally and pushes the manifest if connected */
  const shareFiles = useCallback((files: File[]) => {
    stagedFilesRef.current = files;
    
    // Reset file progresses
    const newProgresses: Record<number, number> = {};
    files.forEach((_, i) => newProgresses[i] = 0);
    setFileProgresses(newProgresses);
    setCompletedFiles(new Set());

    const dc = dcRef.current;
    if (dc && dc.readyState === 'open') {
      const manifestPayload = files.map((f, i) => ({ index: i, name: f.name, size: f.size }));
      dc.send(JSON.stringify({ type: 'file_manifest', manifest: manifestPayload }));
      setStatus('Waiting for peer to request a file...');
    }
  }, []);

  /**
   * Sender dynamically appends more files to the live session.
   * Sends an updated manifest over the open DataChannel — safe even mid-transfer
   * because the DataChannel already separates JSON strings from binary chunks.
   */
  const addFiles = useCallback((newFiles: File[]) => {
    const dc = dcRef.current;
    if (!dc || dc.readyState !== 'open') return;

    // Deduplicate by name+size against already-staged files
    const existing = new Set(stagedFilesRef.current.map(f => `${f.name}-${f.size}`));
    const unique = newFiles.filter(f => !existing.has(`${f.name}-${f.size}`));
    if (unique.length === 0) return;

    // Append to staged files — new files get indices starting from current length
    const startIndex = stagedFilesRef.current.length;
    stagedFilesRef.current = [...stagedFilesRef.current, ...unique];

    // Initialise progress entries for the new files
    setFileProgresses(prev => {
      const next = { ...prev };
      unique.forEach((_, i) => { next[startIndex + i] = 0; });
      return next;
    });

    // Broadcast the full updated manifest to the receiver
    const manifestPayload = stagedFilesRef.current.map((f, i) => ({ index: i, name: f.name, size: f.size }));
    dc.send(JSON.stringify({ type: 'file_manifest', manifest: manifestPayload }));
  }, []);

  /** Receiver signals to Sender that a file is queued (not yet requested) */
  const sendQueueSignal = useCallback((index: number) => {
    const dc = dcRef.current;
    if (dc && dc.readyState === 'open') {
      dc.send(JSON.stringify({ type: 'queue_file', index }));
    }
  }, []);

  /** Cancel the currently active transfer (works on both sender and receiver) */
  const cancelTransfer = useCallback(() => {
    const dc = dcRef.current;
    if (!dc || dc.readyState !== 'open') return;

    if (role === 'sender') {
      // Signal the streaming loop to stop
      cancelledRef.current = true;
      pausedRef.current = false;
      setIsPaused(false);
      // Unblock if currently paused so the cancel flag is checked immediately
      if (resumeResolverRef.current) {
        resumeResolverRef.current();
        resumeResolverRef.current = null;
      }
      // Note: the streamFile loop itself will send the 'cancel' msg to the receiver
    } else {
      // Receiver side: discard partial data and notify sender
      stopSpeedTicker();
      setIsPaused(false);
      receiveBufferRef.current = [];
      receivedSizeRef.current = 0;
      if (fileStreamRef.current) {
        fileStreamRef.current.abort().catch(() => {});
        fileStreamRef.current = null;
      }
      let hadOpfsFile = false;
      if (opfsWritableRef.current) {
        opfsWritableRef.current.abort().catch(() => {});
        opfsWritableRef.current = null;
        opfsFileHandleRef.current = null;
        hadOpfsFile = true;
      }
      if (opfsWorkerRef.current) {
        terminateOpfsWorker();
        opfsFileHandleRef.current = null;
        hadOpfsFile = true;
      }
      // Delete the partial OPFS entry — otherwise it's left orphaned and can
      // block (or get confusingly reused by) a later attempt at this same file.
      if (hadOpfsFile) removeOpfsFile(incomingFilenameRef.current);
      downloadingIndexRef.current = null;
      setDownloadingIndex(null);
      setProgress(0);
      setStatus('Transfer cancelled.');
      dc.send(JSON.stringify({ type: 'cancel', index: incomingFileIndexRef.current }));
    }
  }, [role, stopSpeedTicker, terminateOpfsWorker, removeOpfsFile]);

  /** Receiver requests a specific file from the sender */
  const requestFile = useCallback(async (index: number) => {
    // Synchronous re-entrancy guard: rejects a second call (the queue-draining
    // effect firing again before this call's own reservation commits, a double
    // click on "Get", a second "Download All" click) regardless of React render
    // timing, since this check and the reservation below run before any await.
    if (downloadingIndexRef.current !== null) return;
    const dc = dcRef.current;
    if (dc && dc.readyState === 'open') {
      const fileInfo = manifestRef.current.find(f => f.index === index);
      if (!fileInfo) return;

      // Reserve the slot synchronously, before the first await below — this lands
      // in the same React batch as the caller's own state update (e.g. the queue
      // effect's setDownloadQueue), closing the window where downloadingIndex
      // would otherwise stay null across several renders while
      // navigator.storage.estimate() (a real IPC round-trip) is still pending.
      downloadingIndexRef.current = index;
      setDownloadingIndex(index);

      const win = window as WindowWithFilePicker;
      const saveFilePicker = win.showSaveFilePicker;

      // navigator.storage.estimate() reports the quota for this origin's own
      // sandboxed storage (OPFS/IndexedDB/CacheStorage) — it says nothing about
      // real disk space, and is irrelevant when the File System Access API is
      // about to stream straight into a real, user-chosen file outside that
      // sandbox entirely. Gating on it unconditionally could reject a huge file
      // that would have saved fine, purely because the browser's sandboxed-
      // storage allowance (often far smaller than actual free disk, especially
      // on Android) happens to be smaller than the file. Only relevant — and
      // only checked — when OPFS is actually what's about to receive the data.
      if (!saveFilePicker && typeof navigator !== 'undefined' && navigator.storage && navigator.storage.estimate) {
        try {
          const { quota, usage } = await navigator.storage.estimate();
          const available = (quota ?? 0) - (usage ?? 0);
          if (fileInfo.size > available) {
            toast.error("Not enough disk space available for this download!");
            downloadingIndexRef.current = null;
            setDownloadingIndex(null);
            return;
          }
        } catch (err) {
          // Ignore estimation errors
        }
      }

      requestWakeLock();

      if (saveFilePicker) {
        // Fast path: if the user already chose a download folder, write directly
        // into it — no dialog at all. Falls back to showSaveFilePicker if the
        // handle was cleared or browser revoked permission mid-session.
        if (directoryHandleRef.current) {
          try {
            const fileHandle = await directoryHandleRef.current.getFileHandle(
              fileInfo.name, { create: true }
            );
            const writable = await (fileHandle as unknown as FileSystemHandleLike).createWritable();
            fileStreamRef.current = writable;
          } catch (err) {
            // Permission may have been revoked — clear the stale handle and
            // fall back to the per-file picker for this download.
            console.warn('Directory write failed, clearing handle and falling back to save dialog.', err);
            directoryHandleRef.current = null;
            setDownloadDirectoryName(null);
            try {
              const handle = await saveFilePicker({ suggestedName: fileInfo.name, startIn: 'downloads' });
              const writable = await handle.createWritable();
              fileStreamRef.current = writable;
            } catch (err2) {
              console.warn('Save prompt cancelled or failed.', err2);
              downloadingIndexRef.current = null;
              setDownloadingIndex(null);
              return;
            }
          }
        } else {
          // No directory selected — show the per-file save dialog as before.
          try {
            const handle = await saveFilePicker({
              suggestedName: fileInfo.name,
              // Defaults straight into Downloads with the filename filled in,
              // making it a single click rather than navigating there manually.
              startIn: 'downloads',
            });
            const writable = await handle.createWritable();
            fileStreamRef.current = writable;
          } catch (err) {
            console.warn('Save prompt cancelled or failed.', err);
            downloadingIndexRef.current = null;
            setDownloadingIndex(null);
            return;
          }
        }
      } else if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.getDirectory) {
        try {
          const root = await navigator.storage.getDirectory();
          const handle = (await root.getFileHandle(fileInfo.name, { create: true })) as unknown as FileSystemHandleLike;

          if (typeof handle.createWritable === 'function') {
            // Chromium: async writable stream works directly on the main thread.
            const writable = await handle.createWritable();
            opfsFileHandleRef.current = handle;
            opfsWritableRef.current = writable;
            fileStreamRef.current = null;
          } else {
            // Safari: no createWritable(), and createSyncAccessHandle() is only
            // reachable from inside a worker — Safari also can't structured-clone
            // a FileSystemFileHandle across postMessage, so the worker opens the
            // OPFS file itself by name rather than receiving this handle.
            const worker = new Worker('/opfs-sync-writer.worker.js');
            await new Promise<void>((resolve, reject) => {
              worker.onmessage = (e) => {
                if (e.data?.type === 'ready') resolve();
                else if (e.data?.type === 'error') reject(new Error(e.data.message));
              };
              worker.onerror = () => reject(new Error('OPFS worker failed to start'));
              worker.postMessage({ type: 'init', fileName: fileInfo.name });
            });
            opfsWorkerRef.current = worker;
            opfsFileHandleRef.current = handle;
            opfsWritableRef.current = null;
            fileStreamRef.current = null;
            // The init-phase handler above only matters until 'ready'/'error' —
            // its resolve/reject already fired, so replace it before any chunk
            // writes start. Otherwise a write error mid-transfer posts 'error'
            // into a dead, already-settled promise and vanishes silently,
            // leaving the UI stuck at 0% forever with no feedback.
            worker.onmessage = (e) => {
              if (e.data?.type !== 'error') return;
              console.error('OPFS worker write error:', e.data.message);
              toast.error('Download failed — could not write to storage.');
              terminateOpfsWorker();
              opfsFileHandleRef.current = null;
              stopSpeedTicker();
              releaseWakeLock();
              downloadingIndexRef.current = null;
              setDownloadingIndex(null);
              setProgress(0);
              setStatus('Download failed.');
              if (dcRef.current?.readyState === 'open') {
                dcRef.current.send(JSON.stringify({ type: 'cancel', index: incomingFileIndexRef.current }));
              }
            };
          }
        } catch (err) {
          console.warn('OPFS failed, falling back to RAM buffer', err);
          terminateOpfsWorker();
          opfsFileHandleRef.current = null;
          opfsWritableRef.current = null;
          fileStreamRef.current = null;
          receiveBufferRef.current = [];
        }
      } else {
        fileStreamRef.current = null;
        opfsFileHandleRef.current = null;
        opfsWritableRef.current = null;
        receiveBufferRef.current = [];
      }

      dc.send(JSON.stringify({ type: 'request_file', index }));
    }
  }, [requestWakeLock, terminateOpfsWorker, stopSpeedTicker, releaseWakeLock]);

  // ── Disconnect Peer (Sender-initiated kick) ────────────────────────────────
  // Evicts the receiver while keeping staged files. A new room code requires a new socket.
  //
  // refreshCode = false → keep same room code (receiver could rejoin if they know it)
  // refreshCode = true  → rotate to a fresh code  (receiver cannot rejoin)

  const disconnectPeer = useCallback((refreshCode: boolean = false) => {
    // 1. Abort any in-flight streaming loop before touching WebRTC.
    //    Without this, streamFile's next dc.send() call throws on the dead
    //    channel and permanently wedges currentlyStreamingRef.
    cancelledRef.current = true;
    pausedRef.current = false;
    setIsPaused(false);
    if (resumeResolverRef.current) {
      resumeResolverRef.current();
      resumeResolverRef.current = null;
    }

    // 2. Stop all timers / wake lock.
    stopSpeedTicker();
    if (disconnectGraceTimerRef.current) {
      clearTimeout(disconnectGraceTimerRef.current);
      disconnectGraceTimerRef.current = null;
    }
    releaseWakeLock();

    // 3. Notify the backend (and through it, the receiver) BEFORE tearing down
    //    WebRTC — the kick_receiver message travels over the signaling WS, which
    //    is still open at this point.
    const codeAtKickTime = code;
    sendSignalingMessage({ type: 'kick_receiver', code: codeAtKickTime, role: 'sender' });

    // 4. Tear down WebRTC. We set pcRef/dcRef to null first so any delayed
    //    onconnectionstatechange events from the PC we're closing are ignored by
    //    the "if (pcRef.current !== pc) return" guards in setupPeerConnection.
    const oldPc = pcRef.current;
    const oldDc = dcRef.current;
    pcRef.current = null;
    dcRef.current = null;
    try { oldDc?.close(); } catch { /* ignore */ }
    try { oldPc?.close(); } catch { /* ignore */ }

    // 5. Reset peer / transfer state — but leave stagedFilesRef, selectedFiles,
    //    and the file progress map structure intact. We reset progress to 0
    //    because the next receiver starts from scratch.
    currentlyStreamingRef.current = null;
    setIsStreaming(false);
    setIsPeerConnected(false);
    setProgress(0);
    setQueuedFiles(new Set());
    setCompletedFiles(new Set());
    const resetProgresses: Record<number, number> = {};
    stagedFilesRef.current.forEach((_, i) => { resetProgresses[i] = 0; });
    setFileProgresses(resetProgresses);

    // 6. A new invite requires a new authenticated signaling socket.
    // If the previous socket already expired, re-register before displaying a code.
    if (refreshCode || !code || wsRef.current?.readyState !== WebSocket.OPEN) {
      void connect(refreshCode || !code ? generateCode() : code);
    } else {
      setStatus('Receiver disconnected. Waiting for next peer...');
    }
  }, [code, stopSpeedTicker, releaseWakeLock, sendSignalingMessage, connect]);

  // ── Cleanup ──────────────────────────────────────────────────────────────────

  const disconnect = useCallback(() => {
    stopSpeedTicker();
    stopRoomTimer();
    releaseWakeLock();
    if (disconnectGraceTimerRef.current) {
      clearTimeout(disconnectGraceTimerRef.current);
      disconnectGraceTimerRef.current = null;
    }
    // Best-effort: tell the peer we're leaving *before* tearing the channel
    // down, so it cleans up (closes/deletes any in-progress OPFS write, resets
    // its UI) instead of being left waiting forever for chunks/eof that will
    // never arrive — e.g. "Cancel & Start Over" used to just vanish, leaving
    // the other side stuck showing "Receiving..."/"Sending..." at 0% forever.
    if (dcRef.current?.readyState === 'open') {
      try { dcRef.current.send(JSON.stringify({ type: 'cancel', index: currentlyStreamingRef.current ?? incomingFileIndexRef.current })); } catch { /* ignore */ }
    }
    pausedRef.current = false;
    setIsPaused(false);
    if (resumeResolverRef.current) {
      resumeResolverRef.current();
      resumeResolverRef.current = null;
    }
    const ws = wsRef.current;
    const dc = dcRef.current;
    const pc = pcRef.current;
    wsRef.current = null;
    dcRef.current = null;
    pcRef.current = null;
    ws?.close();
    dc?.close();
    pc?.close();
    setCode(null);
    setCompletedFiles(new Set());
    setIsPeerConnected(false);
  }, [stopSpeedTicker, stopRoomTimer]);

  return {
    code,
    status,
    progress,
    fileProgresses,
    queuedFiles,
    isPeerConnected,
    roomTimeRemaining,
    completedFiles,
    isPaused,
    isStreaming,
    speedBytesPerSec,
    etaSeconds,
    receivedFile,
    manifest,
    downloadingIndex,
    connect,
    shareFiles,
    addFiles,
    sendQueueSignal,
    cancelTransfer,
    requestFile,
    pause,
    resume,
    disconnect,
    disconnectPeer,
    downloadDirectoryName,
    setDownloadDirectory,
    clearDownloadDirectory,
  };
}
