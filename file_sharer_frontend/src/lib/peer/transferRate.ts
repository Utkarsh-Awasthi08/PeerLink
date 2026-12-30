/** Payload throughput over a rolling 3-second window; ETA has separate smoothing.
 * Timestamps are monotonic milliseconds. Call with acknowledged/written bytes,
 * including unchanged counts during stalls. Keep this in sync with Swift TransferRate.
 */
export class TransferRate {
  private points: { time: number; bytes: number }[] = [];
  private average: number | null = null;

  reset() { this.points = []; this.average = null; }

  sample(time: number, bytes: number, total: number): { speed: number; eta: number | null } | null {
    const previous = this.points[this.points.length - 1];
    if (!previous || bytes < previous.bytes || time < previous.time || time - previous.time > 5000) {
      this.points = [{ time, bytes }];
      this.average = null;
      return { speed: 0, eta: null };
    }
    const elapsed = time - previous.time;
    if (elapsed < 500) return null;
    this.points.push({ time, bytes });
    const cutoff = time - 3000;
    // Keep the point immediately before the cutoff and interpolate the boundary.
    while (this.points.length > 2 && this.points[1].time <= cutoff) this.points.shift();
    const first = this.points[0], second = this.points[1];
    const start = Math.max(first.time, cutoff);
    const startBytes = first.bytes + (second.bytes - first.bytes) * (start - first.time) / (second.time - first.time);
    const speed = Math.max(0, (bytes - startBytes) * 1000 / (time - start));
    const intervalRate = (bytes - previous.bytes) * 1000 / elapsed;
    const weight = 1 - Math.exp(-elapsed / 5000);
    this.average = this.average === null ? intervalRate : this.average + weight * (intervalRate - this.average);
    return { speed, eta: speed > 0 && this.average > 0 ? Math.max(0, total - bytes) / this.average : null };
  }
}

/** Decimal network throughput units, shared with the Mac app. */
export function formatTransferSpeed(bps: number): string {
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} MB/s`;
  if (bps >= 1000) return `${(bps / 1000).toFixed(0)} KB/s`;
  return `${bps.toFixed(0)} B/s`;
}

/** Use decimal units consistently with the native apps; show both amounts in the total's unit. */
export function formatTransferAmount(bytes: number, total: number): string {
  const scale = total >= 1_000_000 ? 1_000_000 : total >= 1000 ? 1000 : 1;
  const unit = scale === 1_000_000 ? 'MB' : scale === 1000 ? 'KB' : 'B';
  const format = (n: number) => (n / scale).toFixed(scale === 1 ? 0 : 1) + ' ' + unit;
  return format(Math.max(0, Math.min(bytes, total))) + ' / ' + format(total);
}

/** Decimal file sizes, consistent with the transfer progress and native clients. */
export function formatFileSize(bytes: number): string {
  if (bytes >= 1_000_000) return (bytes / 1_000_000).toFixed(1) + ' MB';
  if (bytes >= 1000) return (bytes / 1000).toFixed(1) + ' KB';
  return bytes + ' B';
}
