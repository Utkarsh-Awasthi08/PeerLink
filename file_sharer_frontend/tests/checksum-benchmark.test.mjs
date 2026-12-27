import test from 'node:test';
import assert from 'node:assert/strict';
import {runChecksumBenchmark} from '../src/lib/transfer/checksumBenchmark.mjs';
import {CHECKSUM_BLOCK,CHUNK} from '../src/lib/transfer/protocol.mjs';

test('benchmark measures all four methods, and native and WASM 4 MiB digests match',async()=>{
 const file=new Blob([new Uint8Array(CHECKSUM_BLOCK+17).fill(42)]);
 const reads=[];
 const source={size:file.size,slice(start,end){reads.push([start,end]);return file.slice(start,end);}};
 const result=await runChecksumBenchmark(source,{rounds:1});
 assert.equal(result.matching,true);
 assert.deepEqual(result.results.map(r=>r.blockSize),[64*1024,1024*1024,CHECKSUM_BLOCK,CHECKSUM_BLOCK]);
 assert.ok(result.results.every(r=>Number.isFinite(r.medianMs)&&r.medianMs>=0&&r.times.length===1));
 assert.equal(reads.length,Math.ceil(file.size/(64*1024))+Math.ceil(file.size/(1024*1024))+2*Math.ceil(file.size/CHECKSUM_BLOCK));
 assert.ok(reads.every(([start,end])=>end-start<=CHECKSUM_BLOCK));
});
test('benchmark cancellation prevents another file read',async()=>{
 const controller=new AbortController();let reads=0;
 const source={size:CHECKSUM_BLOCK,slice(){reads++;return {arrayBuffer:async()=>{controller.abort();return new ArrayBuffer(CHUNK);}};}};
 await assert.rejects(runChecksumBenchmark(source,{rounds:1,signal:controller.signal}),/cancelled/);
 assert.equal(reads,1);
});
