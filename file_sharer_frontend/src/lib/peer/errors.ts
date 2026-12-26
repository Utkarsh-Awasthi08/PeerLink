import { StorageUnavailableError } from '@/lib/transfer/storagePolicy.mjs';

export type ProblemKind = 'storage-unavailable' | 'storage-permission' | 'storage-quota'
  | 'storage-write' | 'integrity' | 'timeout' | 'network' | 'cancelled' | 'invalid-files' | 'unknown';

export class PeerProblem extends Error {
  constructor(readonly kind: ProblemKind, message: string) {
    super(message);
    this.name = 'PeerProblem';
  }
}

export interface ActionableProblem {
  kind: ProblemKind;
  message: string;
  reconnect: boolean;
}

/** Translate exceptions at the UI boundary; avoid displaying raw platform/peer error text. */
export function explainFailure(error: unknown, source: 'download' | 'upload' | 'folder' | 'manifest' = 'download'): ActionableProblem {
  const problem = (kind: ProblemKind, message: string, reconnect = false) => ({ kind, message, reconnect });
  if (error instanceof PeerProblem) return problem(error.kind, error.message);
  const wrapped = error instanceof StorageUnavailableError;
  const value = error as { name?: string; message?: string } | null;
  const name = wrapped ? error.originalName : value?.name;
  const message = (wrapped ? error.detail : value?.message || '').toLowerCase();

  if (name === 'QuotaExceededError' || /exceeds browser storage quota|disk full|quota exceeded|no space left/.test(message))
    return problem('storage-quota', 'Not enough browser or disk storage. Free space or clear unused PeerLink site data, then try again. Clearing site data removes saved partials.');
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError')
    return problem('storage-permission', 'Storage access was denied. Allow file access in your browser, choose a writable folder or use a regular browser window, then retry.');
  if (name === 'AbortError' && source === 'folder')
    return problem('cancelled', 'Folder selection cancelled. Your previous download destination is unchanged.');
  if (wrapped)
    return problem('storage-unavailable', 'Browser disk storage is unavailable. Try a regular browser window; private browsing can restrict storage.');
  if (/resume checkpoint|integrity|checksum|verification|size mismatch|saved file|invalid acknowledged offset|invalid chunk size/.test(message))
    return problem('integrity', 'File integrity could not be verified. Ask the sender to share the unchanged original and retry; do not use an unverified file.');
  if (/peer exceeded receive window/.test(message))
    return problem('network', 'The peer sent more data than allowed. Connection stopped to protect storage. Refresh both tabs and retry the invite.');
  if (/unsupported transfer protocol/.test(message))
    return problem('network', 'The two tabs use different transfer versions. Refresh both pages and create a new invite.');
  if (/receiving timed out; retry to resume/.test(message))
    return problem('timeout', 'Transfer stopped responding. Reconnecting to resume a saved disk download if possible.', true);
  if (/cancellation acknowledgement timed out/.test(message))
    return problem('network', 'The peer did not confirm cancellation. Retry the connection before downloading another file.');
  if (/timed out|timeout/.test(message))
    return problem('timeout', 'The transfer took too long to respond. Keep both tabs open, check your connection and available storage, then retry.');
  if (/cancelled or connection closed|connection closed|channel closed/.test(message))
    return problem('network', 'The transfer was interrupted. Keep both tabs open and retry the same invite to resume a saved disk download.');
  if (name === 'NotReadableError' || name === 'NoModificationAllowedError' || name === 'InvalidStateError'
      || /storage worker|storage closed|write failed|short write/.test(message))
    return problem('storage-write', source === 'upload'
      ? 'The source file could not be read. Make sure it is still available, select it again and retry.'
      : 'Could not write to storage. Check free space, close other tabs using the same download and try again.');
  if (source === 'manifest') {
    if (/duplicate destination/.test(message))
      return problem('invalid-files', 'Two files have the same destination name. Rename one before sharing.');
    if (/unsafe file name/.test(message))
      return problem('invalid-files', 'A file name contains unsupported characters or is too long. Rename it before sharing.');
    return problem('invalid-files', 'The file list is invalid or too large. Select fewer files and try again.');
  }
  if (source === 'folder')
    return problem('storage-write', 'Could not open this folder. Choose another writable folder or use browser downloads.');
  if (source === 'upload')
    return problem('unknown', 'Could not send the file. Check that the original file is still available and ask the receiver to retry.');
  return problem('unknown', 'Could not finish the download. Check your connection and storage, then choose Get to retry.');
}

export function signalingFailure(reason: string): string {
  if (/rate limit|capacity|too many/i.test(reason))
    return 'Signaling is busy or rate-limited. Wait a minute, then retry the invite.';
  if (/expired|revoked/i.test(reason))
    return 'Room membership expired. Ask the sender to reopen the invite or create a new one.';
  return 'The signaling request was rejected. Check the invite and refresh both tabs before retrying.';
}
