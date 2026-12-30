'use client';

import {
  createContext,
  useContext,
  useState,
  useCallback,
  useEffect,
  useRef,
  type ReactNode,
  type Dispatch,
  type SetStateAction,
} from 'react';
import toast from 'react-hot-toast';
import { usePeerLink, generateCode, type ReceivedFile, type FileManifestItem } from '@/hooks/usePeerLink';

// Keep distinct files with the same display name and length in different
// selected subfolders. The wire manifest can then reject conflicting names
// explicitly instead of silently dropping one of the files.
const selectionKey = (file: File) => JSON.stringify([file.webkitRelativePath || file.name, file.size, file.lastModified]);

// ─── Re-export types that page.tsx and mini-player need ──────────────────────
export type { ReceivedFile, FileManifestItem };

// ─── Context shape ────────────────────────────────────────────────────────────

type PeerLinkHookReturn = ReturnType<typeof usePeerLink>;

interface PeerLinkContextValue {
  // The sender lives in the shared layout and survives navigation.
  sender: PeerLinkHookReturn;

  // Page-local UI state that MUST survive navigation so the transfer card
  // is fully restored when the user returns to "/"
  selectedFiles: File[];
  setSelectedFiles: Dispatch<SetStateAction<File[]>>;
  isSharing: boolean;
  setIsSharing: Dispatch<SetStateAction<boolean>>;
  activeTab: 'upload' | 'download';
  setActiveTab: Dispatch<SetStateAction<'upload' | 'download'>>;

  // Convenience handlers (extracted from Home() so page.tsx stays thin)
  handleFilesSelected: (files: File[]) => void;
  handleShare: () => void;
  handleCancelShare: () => void;
  handleAddMoreFiles: (files: File[]) => void;
  /** Sender: evict current receiver, keep same room code. Files stay staged. */
  handleDisconnectPeer: () => void;
  /** Sender: evict current receiver AND rotate to a fresh room code. Files stay staged. */
  handleKickAndRefresh: () => void;
}

// ─── Context creation ─────────────────────────────────────────────────────────

const PeerLinkContext = createContext<PeerLinkContextValue | null>(null);

// ─── Provider ─────────────────────────────────────────────────────────────────

export function PeerLinkProvider({ children }: { children: ReactNode }) {
  // The receiver is owned by /d/[code]; do not allocate a duplicate idle receiver here.
  const sender = usePeerLink({ role: 'sender' });

  // ── UI state that must survive navigation ────────────────────────────────
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [isSharing,     setIsSharing]     = useState(false);
  const [activeTab,     setActiveTab]     = useState<'upload' | 'download'>('upload');

  // Keep a stable ref to sender so the beforeunload handler below doesn't
  // capture a stale closure over the very first render's sender object.
  const senderRef   = useRef(sender);
  senderRef.current = sender;

  // ── Cleanup on browser tab close / refresh ───────────────────────────────
  // When the user actually closes the tab we do want to tear down connections
  // gracefully so the peer doesn't get stuck mid-transfer with no explanation.
  useEffect(() => {
    const onUnload = () => {
      senderRef.current.disconnect();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, []);

  // ── Convenience handlers ─────────────────────────────────────────────────

  const handleFilesSelected = useCallback((files: File[]) => {
    setSelectedFiles(prev => {
      const existing = new Set(prev.map(selectionKey));
      const uniqueFiles = files.filter(f => { const key = selectionKey(f); if (existing.has(key)) return false; existing.add(key); return true; });
      
      if (uniqueFiles.length > 0) {
        toast.success(`${uniqueFiles.length} file(s) selected for sharing.`);
      }
      
      return [...prev, ...uniqueFiles];
    });
  }, []);

  const handleShare = useCallback(() => {
    if (selectedFiles.length === 0) return;
    if (!senderRef.current.shareFiles(selectedFiles)) return;
    setIsSharing(true);
    void senderRef.current.connect(generateCode());
  }, [selectedFiles]);

  const handleCancelShare = useCallback(() => {
    senderRef.current.disconnect();
    setIsSharing(false);
    setSelectedFiles([]);
  }, []);

  const handleAddMoreFiles = useCallback((files: File[]) => {
    if (!files.length) return;
    const existing = new Set(selectedFiles.map(selectionKey));
    const unique = files.filter(f => {
      const key = selectionKey(f);
      if (existing.has(key)) return false;
      existing.add(key);
      return true;
    });
    if (unique.length && senderRef.current.shareFiles([...selectedFiles, ...unique])) {
      setSelectedFiles([...selectedFiles, ...unique]);
      toast.success(`${unique.length} additional file(s) added.`);
    }
  }, [selectedFiles]);

  const handleDisconnectPeer = useCallback(() => {
    senderRef.current.disconnectPeer(false);
  }, []);

  const handleKickAndRefresh = useCallback(() => {
    senderRef.current.disconnectPeer(true);
  }, []);


  return (
    <PeerLinkContext.Provider
      value={{
        sender,
        selectedFiles,
        setSelectedFiles,
        isSharing,
        setIsSharing,
        activeTab,
        setActiveTab,
        handleFilesSelected,
        handleShare,
        handleCancelShare,
        handleAddMoreFiles,
        handleDisconnectPeer,
        handleKickAndRefresh,
      }}
    >
      {children}
    </PeerLinkContext.Provider>
  );
}

// ─── Consumer hook ────────────────────────────────────────────────────────────

export function usePeerLinkContext(): PeerLinkContextValue {
  const ctx = useContext(PeerLinkContext);
  if (!ctx) {
    throw new Error('usePeerLinkContext must be used inside <PeerLinkProvider>');
  }
  return ctx;
}
