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
            disabled={isDownloading}
            required
            maxLength={ROOM_CODE_LENGTH}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          {error && <p className="mt-1 text-sm text-red-600">{error}</p>}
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
      <div className="mt-4 text-left bg-orange-50 border border-orange-200 p-3 rounded-xl text-xs text-orange-800 w-full">
        <p className="font-bold flex items-center gap-1 mb-1">🦁 Using Brave Browser?</p>
        <p className="mb-1">Brave blocks local connections by default for both sender and receiver. To fix:</p>
        <ol className="list-decimal list-inside space-y-0.5 text-[11px]">
          <li>Go to <code className="bg-orange-100 px-1 rounded">brave://settings/privacy</code></li>
          <li>Find <strong>WebRTC IP Handling Policy</strong></li>
          <li>Set to <strong>Default public and private interfaces</strong></li>
          <li>Also click the 🦁 icon in the address bar and turn <strong>Brave Shields</strong> off for this site</li>
        </ol>
      </div>
    </div>
  );
}