import type { ChecksumProgress } from '@/lib/transfer/protocol.mjs';
import ProgressBar from './ProgressBar';

export function checksumPercent(progress: ChecksumProgress) {
  return progress.complete ? 100 : progress.totalBytes > 0
    ? Math.min(99, Math.floor(progress.checkedBytes / progress.totalBytes * 100)) : 0;
}

export default function ChecksumStatus({ progress, name }: { progress?: ChecksumProgress; name: string }) {
  if (!progress) return null;
  const elapsed = (progress.elapsedMs / 1000).toFixed(2);
  const percent = checksumPercent(progress);
  return (
    <div className="mt-2 space-y-1 text-xs text-gray-600">
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <span className="font-medium">{progress.complete ? 'Source checksum finished' : 'Checking source checksum'}</span>
        <span className="tabular-nums">{progress.complete ? `${elapsed}s` : `${percent}% · ${elapsed}s checking`}</span>
      </div>
      {!progress.complete && <ProgressBar progress={percent} label={`Source checksum for ${name}`}
        trackClass="h-1.5 bg-indigo-100" barClass="bg-indigo-500" />}
    </div>
  );
}
