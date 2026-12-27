import { openAsBlob } from 'node:fs';
import { runChecksumBenchmark } from '../src/lib/transfer/checksumBenchmark.mjs';

// Use a real file when supplied, otherwise a 22 MiB synthetic source.
const file=process.argv[2]?await openAsBlob(process.argv[2]):new Blob([new Uint8Array(22*1024*1024)]);
const result=await runChecksumBenchmark(file);
console.log(`Source: ${(result.size/1048576).toFixed(2)} MiB; ${result.rounds} rounds`);
console.table(result.results.map(r=>({method:r.name,medianMs:r.medianMs.toFixed(2),'MiB/s':r.mibPerSecond.toFixed(2),
  runs:r.times.map(x=>x.toFixed(2)).join(', ')})));
console.log(`Native and WASM 4 MiB digests agree. WASM initialization: ${result.wasmInitMs.toFixed(2)} ms.`);
