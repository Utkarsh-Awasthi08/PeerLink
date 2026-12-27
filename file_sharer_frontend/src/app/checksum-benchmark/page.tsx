'use client';

import { useEffect, useRef, useState } from 'react';
import ProgressBar from '@/components/ProgressBar';
import type { BenchmarkProgress, BenchmarkResult } from '@/lib/transfer/checksumBenchmark.mjs';

/** Device-local diagnostic. The selected file is never sent over the network. */
export default function ChecksumBenchmarkPage() {
  const [file, setFile] = useState<File | null>(null);
  const [result, setResult] = useState<BenchmarkResult | null>(null);
  const [progress, setProgress] = useState<BenchmarkProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const run = useRef<AbortController | null>(null);
  useEffect(() => () => { run.current?.abort(); run.current = null; }, []);

  async function start() {
    if (!file || run.current) return;
    const controller = new AbortController();
    run.current = controller;
    setBusy(true); setResult(null); setProgress(null); setMessage('');
    try {
      const { runChecksumBenchmark } = await import('@/lib/transfer/checksumBenchmark.mjs');
      const data = await runChecksumBenchmark(file, { signal: controller.signal, onProgress: p => {
        if (run.current === controller) setProgress(p);
      } });
      if (run.current === controller) setResult(data);
    } catch (error) {
      if (run.current === controller) setMessage(controller.signal.aborted ? 'Benchmark cancelled.' :
        error instanceof Error ? error.message : 'Benchmark could not finish.');
    } finally {
      if (run.current === controller) { run.current = null; setBusy(false); }
    }
  }

  return (
    <div className="mx-auto max-w-2xl px-4 py-12 sm:py-16">
      <div className="space-y-6 rounded-2xl border border-blue-100 bg-white p-5 shadow-sm sm:p-8">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Checksum benchmark</h1>
          <p className="mt-2 text-sm text-gray-600">Compare source reading and hashing on this device. Choose the same file on each device; a 22 MB video is a good starting point. The file stays on your device.</p>
        </div>
        <label className="block space-y-2 text-sm font-medium text-gray-700">
          <span>Source file</span>
          <input type="file" disabled={busy} onChange={e => { setFile(e.target.files?.[0] ?? null); setResult(null); setProgress(null); setMessage(''); }}
            className="block w-full rounded-lg border border-gray-200 p-2 text-sm file:mr-3 file:rounded-md file:border-0 file:bg-blue-50 file:px-3 file:py-2 file:font-medium file:text-blue-700" />
        </label>
        <div className="flex flex-wrap gap-3">
          <button type="button" disabled={busy || !file?.size} onClick={start} className="rounded-lg bg-blue-600 px-4 py-2.5 font-semibold text-white disabled:opacity-50">Run 3 rounds</button>
          {busy && <button type="button" onClick={() => run.current?.abort()} className="rounded-lg border border-gray-300 px-4 py-2.5 font-medium text-gray-700">Cancel</button>}
        </div>
        {busy && <div className="space-y-2">
          <p role="status" className="text-sm font-medium text-gray-700">{progress ? `Round ${progress.round}/${progress.rounds}: ${progress.method}` : 'Loading benchmark…'}</p>
          {progress && <ProgressBar label="Benchmark pass progress" progress={progress.total ? Math.floor(progress.bytes/progress.total*100) : 0} />}
        </div>}
        {message && <p role="status" className="text-sm text-gray-700">{message}</p>}
        {result && <div className="space-y-3">
          <h2 className="text-lg font-semibold text-gray-900">Results · {(result.size / 1048576).toFixed(2)} MiB</h2>
          <table className="w-full text-left text-sm">
            <thead className="border-b text-gray-500"><tr><th className="py-2">Method</th><th className="py-2 text-right">Median</th><th className="py-2 text-right">MiB/s</th></tr></thead>
            <tbody>{result.results.map(row => <tr key={row.id} className="border-b border-gray-100"><th scope="row" className="py-3 font-medium text-gray-800">{row.name}</th><td className="whitespace-nowrap py-3 text-right tabular-nums">{(row.medianMs/1000).toFixed(3)}s</td><td className="py-3 text-right tabular-nums">{row.mibPerSecond.toFixed(1)}</td></tr>)}</tbody>
          </table>
          <p className="text-sm font-medium text-green-700" role="status">Native and WASM 4 MiB checksums match.</p>
          <p className="text-xs text-gray-500">Includes file reads and hashing, not transfer time. WASM initialization: {result.wasmInitMs.toFixed(1)} ms (excluded from rounds). The 64 KiB and 1 MiB chains use different block boundaries.</p>
        </div>}
      </div>
    </div>
  );
}
