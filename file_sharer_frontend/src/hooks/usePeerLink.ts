'use client';

import { useEffect, useRef, useSyncExternalStore } from 'react';
import { PeerLinkController } from '@/lib/peer/controller';
import type { Role } from '@/lib/peer/state';

export { generateCode } from '@/lib/roomCode';
export type { ReceivedFile } from '@/lib/peer/state';
export type { TransferFile as FileManifestItem } from '@/lib/transfer/protocol.mjs';

/** React adapter only. Each mounted role owns one reusable session controller. */
export function usePeerLink({ role, code }: { role: Role; code?: string }) {
  const ref = useRef<PeerLinkController | null>(null);
  if (!ref.current) ref.current = new PeerLinkController(role, code);
  const controller = ref.current;
  const { store, transfer } = controller;
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
  useEffect(() => () => controller.dispose(), [controller]);

  return {
    ...state,
    connect: controller.connect,
    retryConnection: controller.retryConnection,
    disconnect: controller.disconnect,
    disconnectPeer: controller.disconnectPeer,
    shareFiles: transfer.shareFiles,
    addFiles: transfer.addFiles,
    requestFile: transfer.requestFile,
    requestMemoryDownload: transfer.requestMemoryDownload,
    consumeReceivedFile: transfer.consumeReceivedFile,
    sendQueueSignal: transfer.sendQueueSignal,
    cancelTransfer: transfer.cancelTransfer,
    pause: transfer.pause,
    resume: transfer.resume,
    setDownloadDirectory: transfer.setDownloadDirectory,
    clearDownloadDirectory: transfer.clearDownloadDirectory,
  };
}
