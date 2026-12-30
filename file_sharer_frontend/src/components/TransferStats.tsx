'use client';

import { FiZap, FiClock } from 'react-icons/fi';
import { formatTransferAmount, formatTransferSpeed } from '@/lib/peer/transferRate';
import ProgressBar, { normalizedProgress } from './ProgressBar';

interface TransferStatsProps {
  progress: number;
  transferredBytes: number;
  totalBytes: number;
  label: string;
  speedBytesPerSec: number;
  etaSeconds: number | null;
  isPaused?: boolean;
  isTransferring?: boolean; // when true, always show speed + ETA (even if 0)
  color?: 'blue' | 'green';
}

function formatEta(seconds: number): string {
  seconds = Math.max(0, Math.ceil(seconds));
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

export default function TransferStats({
  progress,
  transferredBytes,
  totalBytes,
  label,
  speedBytesPerSec,
  etaSeconds,
  isPaused = false,
  isTransferring = false,
  color = 'blue',
}: TransferStatsProps) {
  const barColor = color === 'green' ? 'bg-green-500' : 'bg-blue-600';
  const trackColor = color === 'green' ? 'bg-green-100' : 'bg-blue-100';

  return (
    <div className="w-full">
      <div className="mb-2">
        <ProgressBar progress={progress} label={label} paused={isPaused}
          trackClass={`h-3 ${trackColor}`} barClass={barColor} />
      </div>

      {/* Stats row */}
      <div className="flex flex-wrap gap-2 items-center justify-between text-xs text-gray-500">
        <span className="font-semibold text-gray-700">{formatTransferAmount(transferredBytes, totalBytes)} · {normalizedProgress(progress)}%</span>

        <div className="flex items-center gap-3">
          {/* Transfer speed – always visible once transfer is active */}
          {(isTransferring || speedBytesPerSec > 0) && !isPaused && (
            <span className="flex items-center gap-1">
              <FiZap aria-hidden="true" className="w-3 h-3 text-yellow-500" />
              {formatTransferSpeed(speedBytesPerSec)}
            </span>
          )}

          {/* ETA – always visible once transfer is active */}
          {(isTransferring || etaSeconds !== null) && !isPaused && (
            <span className="flex items-center gap-1">
              <FiClock aria-hidden="true" className="w-3 h-3 text-blue-400" />
              {etaSeconds !== null ? `${formatEta(etaSeconds)} left` : '...'}
            </span>
          )}

          {isPaused && (
            <span className="text-yellow-600 font-medium">Paused</span>
          )}
        </div>
      </div>
    </div>
  );
}
