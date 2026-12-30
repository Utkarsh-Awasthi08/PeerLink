import type { ConnectionPath } from './webrtc';
import type { ChecksumProgress, TransferFile } from '@/lib/transfer/protocol.mjs';

export type Role = 'sender' | 'receiver';
export type StatusKind = 'idle' | 'connecting' | 'waiting' | 'ready' | 'preparing'
  | 'transferring' | 'paused' | 'complete' | 'reconnecting' | 'cancelled' | 'disconnected' | 'error';
export interface ReceivedFile {
  id: string;
  blob: Blob;
  filename: string;
  index: number;
  handledByStream?: boolean;
  cleanup?: () => void;
}
export interface PeerState {
  code: string | null;
  status: string;
  statusKind: StatusKind;
  canRetryConnection: boolean;
  progress: number;
  fileProgresses: Record<number, number>;
  fileBytes: Record<number, number>;
  checksumProgresses: Record<string, ChecksumProgress>;
  transferChunkSize: number | null;
  isPaused: boolean;
  speedBytesPerSec: number;
  etaSeconds: number | null;
  isPeerConnected: boolean;
  connectionPath: ConnectionPath | null;
  manifest: TransferFile[];
  downloadingIndex: number | null;
  isStreaming: boolean;
  queuedFiles: Set<number>;
  completedFiles: Set<number>;
  receivedFile: ReceivedFile | null;
  cancelledTransferVersion: number;
  storageFallbackIndex: number | null;
  downloadDirectoryName: string | null;
  autoDownloadAllowed: boolean;
  roomTimeRemaining: null;
}

function initial(code?: string): PeerState {
  return {
    code: code || null, status: 'Idle', statusKind: 'idle', canRetryConnection: false,
    progress: 0, fileProgresses: {}, fileBytes: {}, checksumProgresses: {}, transferChunkSize: null, isPaused: false, speedBytesPerSec: 0, etaSeconds: null,
    isPeerConnected: false, connectionPath: null, manifest: [], downloadingIndex: null, isStreaming: false,
    queuedFiles: new Set(), completedFiles: new Set(), receivedFile: null,
    cancelledTransferVersion: 0, storageFallbackIndex: null, downloadDirectoryName: null,
    autoDownloadAllowed: true, roomTimeRemaining: null,
  };
}

/** Immutable snapshots; construction does not access browser APIs, including during SSR. */
export class PeerStore {
  private state: PeerState;
  private readonly initialState: PeerState;
  private listeners = new Set<() => void>();

  constructor(code?: string) {
    this.initialState = initial(code);
    this.state = this.initialState;
  }

  getSnapshot = () => this.state;
  getServerSnapshot = () => this.initialState;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  update(patch: Partial<PeerState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  status(kind: StatusKind, message: string, canRetryConnection = false) {
    this.update({ statusKind: kind, status: message, canRetryConnection });
  }
}
