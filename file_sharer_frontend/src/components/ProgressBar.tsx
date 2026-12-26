interface Props {
  progress: number;
  label: string;
  paused?: boolean;
  trackClass?: string;
  barClass?: string;
}

export function normalizedProgress(progress: number) {
  return Number.isFinite(progress) ? Math.max(0, Math.min(100, Math.round(progress))) : 0;
}

export default function ProgressBar({ progress, label, paused = false, trackClass = 'h-3 bg-blue-100', barClass = 'bg-blue-600' }: Props) {
  const percent = normalizedProgress(progress);
  return (
    <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
      aria-valuetext={`${percent}%${paused ? ', paused' : ''}`}
      className={`w-full overflow-hidden rounded-full ${trackClass}`}>
      <div aria-hidden="true" className={`h-full rounded-full motion-safe:transition-all duration-300 ${barClass} ${paused ? 'opacity-60' : ''}`}
        style={{ width: `${percent}%` }} />
    </div>
  );
}
