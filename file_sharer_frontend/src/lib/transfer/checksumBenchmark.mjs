// Benchmark only. Production transfers continue using native Web Crypto.
import { createSHA256 } from 'hash-wasm';
import { bounded, chain, chainBytes, check, CHECKSUM_BLOCK, hashHex, ZERO } from './protocol.mjs';

const methods = [
  { id:'native64', name:'Original native (64 KiB)', blockSize:64 * 1024 },
  { id:'native1m', name:'Previous native (1 MiB)', blockSize:1024 * 1024 },
  { id:'native4m', name:'Current native (4 MiB)', blockSize:CHECKSUM_BLOCK },
  { id:'wasm4m', name:'Incremental WASM (4 MiB)', blockSize:CHECKSUM_BLOCK },
];
const median = values => [...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];

/** Each method reads one source block at a time. Compare identical 4 MiB
 * chains, using incremental WASM updates for the prefix and block separately. */
export async function runChecksumBenchmark(file,{rounds=3,signal,onProgress=()=>{}}={}) {
  check([1,3,5].includes(rounds),'Use 1, 3 or 5 benchmark rounds');
  const ensureActive=()=>check(!signal?.aborted,'Benchmark cancelled');
  ensureActive();
  const initStarted=performance.now();
  const wasm=await bounded(createSHA256(),signal);
  const wasmInitMs=performance.now()-initStarted;
  const samples=new Map(methods.map(method=>[method.id,[]]));
  const digests=new Map();
  for(let round=0;round<rounds;round++){
    // Rotate the order to reduce systematic bias from warm file caches.
    for(let i=0;i<methods.length;i++){
      const method=methods[(round+i)%methods.length];
      ensureActive();
      let hash=new Uint8Array(32),legacy=ZERO,lastReport=0;
      onProgress({method:method.name,round:round+1,rounds,bytes:0,total:file.size});
      const started=performance.now();
      for(let offset=0;offset<file.size;offset+=method.blockSize){
        ensureActive();
        const length=Math.min(method.blockSize,file.size-offset);
        const block=await bounded(file.slice(offset,offset+length).arrayBuffer(),signal);
        check(block.byteLength===length,'Source file size mismatch');
        if(method.id==='native64')legacy=await bounded(chain(legacy,block),signal);
        else if(method.id==='native1m' || method.id==='native4m')hash=await bounded(chainBytes(hash,block),signal);
        else hash=wasm.init().update(hash).update(new Uint8Array(block)).digest('binary').slice();
        const now=performance.now();
        if(now-lastReport>=200 || offset+length===file.size){
          onProgress({method:method.name,round:round+1,rounds,bytes:offset+length,total:file.size});lastReport=now;
        }
      }
      ensureActive();
      const elapsedMs=performance.now()-started;
      const digest=method.id==='native64'?legacy:hashHex(hash);
      check(!digests.has(method.id)||digests.get(method.id)===digest,'Source changed between benchmark rounds');
      digests.set(method.id,digest);samples.get(method.id).push(elapsedMs);
    }
  }
  check(digests.get('native4m')===digests.get('wasm4m'),'Native and WASM checksum mismatch');
  return {size:file.size,rounds,wasmInitMs,matching:true,results:methods.map(method=>{
    const times=samples.get(method.id),medianMs=median(times);
    return {...method,times,medianMs,mibPerSecond:medianMs>0?file.size/1048576/(medianMs/1000):0};
  })};
}
