'use client';

import { useState } from 'react';
import { FiDownload } from 'react-icons/fi';
import { isRoomCode, ROOM_CODE_LENGTH } from '@/lib/roomCode';

interface FileDownloadProps {
  onDownload: (code: string) => void;
  isDownloading: boolean;
}

export default function FileDownload({ onDownload, isDownloading }: FileDownloadProps) {
  const [inviteCode, setInviteCode] = useState('');
  const [error, setError] = useState('');

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    const code = inviteCode.trim().toLowerCase();
    if (!isRoomCode(code)) {
      setError('Please enter a valid 10-character invite code.');
      return;
    }

    onDownload(code);
  };

  return (
    <div className="space-y-4">
      <div className="bg-blue-50 p-4 rounded-xl border border-blue-100">
        <h3 className="text-lg font-medium text-blue-800 mb-1">Receive a File</h3>
        <p className="text-sm text-blue-600">
          Enter the invite code shared with you, or open the shareable link directly.
        </p>
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label htmlFor="inviteCode" className="block text-sm font-medium text-gray-700 mb-1">
            Invite Code
          </label>
          <input
            type="text"
            id="inviteCode"
            value={inviteCode}
            onChange={(e) => setInviteCode(e.target.value.toLowerCase())}
            placeholder="Paste your 10-character invite code"
            className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-400 font-mono text-sm text-center"
            aria-invalid={Boolean(error)}
            aria-describedby={error ? 'invite-code-error' : undefined}
            disabled={isDownloading}
            required
            maxLength={ROOM_CODE_LENGTH}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          <p id="invite-code-error" role="alert" className="mt-1 text-sm text-red-700">{error}</p>
        </div>

        <button
          type="submit"
          className="flex items-center justify-center w-full px-4 py-3 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-medium transition-colors disabled:opacity-50"
          disabled={isDownloading}
        >
          {isDownloading ? (
            <span>Connecting...</span>
          ) : (
            <>
              <FiDownload className="mr-2" />
              <span>Connect &amp; Receive</span>
            </>
          )}
        </button>
      </form>
      <p className="mt-4 text-xs text-gray-600">If a connection fails, check that the sender is still online and try another supported browser or network.</p>
    </div>
  );
}