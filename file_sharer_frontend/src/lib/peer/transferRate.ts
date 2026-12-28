/** Smooth the ETA rate over recent samples; keep the displayed speed instantaneous. */
export class TransferRate {
  private previous: { time: number; bytes: number } | null = null;
  private average: number | null = null;

  reset() { this.previous = null; this.average = null; }

  sample(time: number, bytes: number, total: number): { speed: number; eta: number | null } | null {
    const previous = this.previous;
    if (!previous || bytes < previous.bytes || time < previous.time || time - previous.time > 5000) {
      this.previous = { time, bytes };
      this.average = null;
      return { speed: 0, eta: null };
    }
    const elapsed = time - previous.time;
    if (elapsed < 500) return null;
    const speed = (bytes - previous.bytes) * 1000 / elapsed;
    this.previous = { time, bytes };
    // Time-weighted exponential average with a five-second time constant.
    const weight = 1 - Math.exp(-elapsed / 5000);
    this.average = this.average === null ? speed : this.average + weight * (speed - this.average);
    return { speed, eta: this.average > 0 ? Math.max(0, total - bytes) / this.average : null };
  }
}
