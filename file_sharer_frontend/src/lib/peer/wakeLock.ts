/** Release even if a permission request resolves after the transfer ended. */
export class TransferWakeLock {
  private generation = 0;
  private lock: WakeLockSentinel | null = null;

  async acquire() {
    const generation = ++this.generation;
    try {
      if (!('wakeLock' in navigator)) return;
      const lock = await navigator.wakeLock.request('screen');
      if (generation !== this.generation) await lock.release();
      else {
        void this.lock?.release().catch(() => {});
        this.lock = lock;
      }
    } catch { /* wake lock is optional */ }
  }

  release() {
    ++this.generation;
    void this.lock?.release().catch(() => {});
    this.lock = null;
  }
}
