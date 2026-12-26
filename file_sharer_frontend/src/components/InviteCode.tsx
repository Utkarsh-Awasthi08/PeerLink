'use client';

import { useState, useEffect, useRef, useId } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { appUrl as getAppUrl } from '@/lib/publicConfig';
import { FiCopy, FiCheck, FiLink, FiMaximize2, FiX } from 'react-icons/fi';

export default function InviteCode({ port }: { port: string | null }) {
  const [feedback, setFeedback] = useState<{ kind: 'code' | 'link' | 'error'; message: string } | null>(null);
  const [appUrl, setAppUrl] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  useEffect(() => { setAppUrl(getAppUrl()); }, []);
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(null), 4000);
    return () => clearTimeout(timer);
  }, [feedback]);
  useEffect(() => { setFeedback(null); }, [port]);

  if (!port || !appUrl) return null;
  const shareableLink = `${appUrl}/d/${port}`;

  const copy = async (kind: 'code' | 'link') => {
    try {
      await navigator.clipboard.writeText(kind === 'code' ? port : shareableLink);
      setFeedback({ kind, message: kind === 'code' ? 'Invite code copied.' : 'Invite link copied.' });
    } catch {
      setFeedback({ kind: 'error', message: 'Clipboard access was denied. Select and copy the code or link manually.' });
    }
  };

  return (
    <div className="mt-6 p-4 bg-green-50 border border-green-200 rounded-xl">
      <h3 className="text-lg font-semibold text-green-800 mb-1">Ready to Share!</h3>
      <p className="text-sm text-green-700 mb-4">
        Share this private code or link only with your intended receiver. Keep this tab open.
      </p>
      <div className="flex gap-4 items-start">
        <button ref={trigger} type="button" onClick={() => dialog.current?.showModal()}
          aria-label="View full QR code" aria-haspopup="dialog"
          className="flex-shrink-0 p-1.5 bg-white rounded-lg border border-gray-200 hover:shadow-md transition-shadow group relative">
          <QRCodeSVG value={shareableLink} size={72} aria-hidden="true" />
          <span aria-hidden="true" className="absolute inset-0 flex items-center justify-center bg-black/40 opacity-0 group-hover:opacity-100 rounded-lg transition-opacity">
            <FiMaximize2 className="w-5 h-5 text-white" />
          </span>
        </button>
        <div className="flex-1 flex flex-col gap-2 min-w-0">
          <div className="flex items-center">
            <input aria-label="Invite code" readOnly value={port}
              className="flex-1 bg-white p-2.5 rounded-l-md border border-r-0 border-gray-300 font-mono text-sm font-bold text-gray-800 min-w-0" />
            <button type="button" onClick={() => void copy('code')} aria-label="Copy invite code"
              className="p-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-r-md transition-colors">
              {feedback?.kind === 'code' ? <FiCheck aria-hidden="true" className="w-4 h-4" /> : <FiCopy aria-hidden="true" className="w-4 h-4" />}
            </button>
          </div>
          <div className="flex items-center">
            <input aria-label="Invite link" readOnly value={shareableLink}
              className="flex-1 bg-white p-2.5 rounded-l-md border border-r-0 border-gray-300 text-xs text-gray-700 font-mono min-w-0" />
            <button type="button" onClick={() => void copy('link')} aria-label="Copy invite link"
              className="p-2.5 bg-purple-600 hover:bg-purple-700 text-white rounded-r-md transition-colors">
              {feedback?.kind === 'link' ? <FiCheck aria-hidden="true" className="w-4 h-4" /> : <FiLink aria-hidden="true" className="w-4 h-4" />}
            </button>
          </div>
        </div>
      </div>
      <div role="status" aria-live="polite" className="text-xs text-green-800 mt-2">{feedback?.kind !== 'error' ? feedback?.message : ''}</div>
      <div role="alert" className="text-xs text-red-800">{feedback?.kind === 'error' ? feedback.message : ''}</div>
      <dialog ref={dialog} aria-labelledby={titleId} onClose={() => trigger.current?.focus()}
        className="m-auto rounded-2xl p-6 shadow-2xl max-w-xs w-[calc(100%-2rem)] backdrop:bg-black/60">
        <div className="flex flex-col items-center gap-4">
          <div className="flex w-full items-center justify-between">
            <h3 id={titleId} className="text-lg font-semibold text-gray-800">Scan to Receive</h3>
            <button type="button" onClick={() => dialog.current?.close()} aria-label="Close QR code"
              className="text-gray-600 hover:text-gray-800 p-2">
              <FiX aria-hidden="true" className="w-5 h-5" />
            </button>
          </div>
          <QRCodeSVG value={shareableLink} size={220} marginSize={4} aria-label="QR code for the invite link" />
          <p className="text-xs text-gray-600 text-center">Scan with your phone camera to open the invite and choose a file.</p>
        </div>
      </dialog>
    </div>
  );
}
