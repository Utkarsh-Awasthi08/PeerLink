import type { StatusKind } from '@/lib/peer/state';

interface Props {
  kind: StatusKind;
  message: string;
  retry?: () => void | Promise<void>;
}

/** Two persistent live regions: polite informational changes, assertive actionable errors. */
export default function TransferStatus({ kind, message, retry }: Props) {
  const error = kind === 'error';
  const style = error ? 'bg-red-50 border-red-200 text-red-800'
    : kind === 'complete' ? 'bg-green-50 border-green-200 text-green-800'
    : kind === 'cancelled' || kind === 'paused' || kind === 'disconnected' ? 'bg-amber-50 border-amber-200 text-amber-900'
    : 'bg-blue-50 border-blue-100 text-blue-800';
  return (
    <div className={`rounded-xl border px-4 py-3 text-sm font-medium ${style}`}>
      <div className="flex items-start gap-2">
        {(kind === 'connecting' || kind === 'preparing' || kind === 'reconnecting') && (
          <span aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 rounded-full border-2 border-blue-500 border-t-transparent motion-safe:animate-spin" />
        )}
        <div className="min-w-0 break-words">
          <div role="status" aria-live="polite" aria-atomic="true">{!error ? message : ''}</div>
          <div role="alert" aria-atomic="true">{error ? message : ''}</div>
        </div>
      </div>
      {retry && (
        <button type="button" onClick={retry} className="mt-3 rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white hover:bg-blue-800">
          Retry connection
        </button>
      )}
    </div>
  );
}
