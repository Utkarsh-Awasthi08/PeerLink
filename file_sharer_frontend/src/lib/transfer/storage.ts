import { bounded, CHECKSUM_ALGORITHM, MAX_RAM, ZERO, check, validCheckpoint } from './protocol.mjs';
import {StorageUnavailableError, OPT_IN_RAM_LIMIT} from './storagePolicy.mjs';

export type Checkpoint = {offset:number; hash:string};
export interface Sink {
  offset:number; hash:string;
  write(data:ArrayBuffer):Promise<void>;
  checkpoint(offset:number,hash:string):Promise<void>;
  close():Promise<void>;
  abort(preserve?:boolean):Promise<void>;
}
export async function diskSink(id:string,size:number,onDone:(file:File)=>void|Promise<void>):Promise<Sink> {
  const key='peerlink-partial:'+id;
  let cp:Checkpoint={offset:0,hash:ZERO};
  try {
    const value=JSON.parse(localStorage.getItem(key)||'null');
    if(value && value.algorithm===CHECKSUM_ALGORITHM && value.size===size && Date.now()-value.time<86400000
      && validCheckpoint(value.offset,size,value.hash)) cp={offset:value.offset,hash:value.hash};
  } catch {}
  let worker:Worker;
  try {worker=new Worker('/opfs-sync-writer-v6.worker.js');}
  catch(error){throw new StorageUnavailableError('start-worker',error);}
  let serial=0;
  const pending=new Map<number,{resolve:(value:unknown)=>void;reject:(reason:Error)=>void}>();
  worker.onmessage=e=>{
    const entry=pending.get(e.data.rpc); if(!entry)return; pending.delete(e.data.rpc);
    if(e.data.error){
      const error=new Error(e.data.error); error.name=e.data.errorName||'Error';
      entry.reject(error);
    }else entry.resolve(e.data.result);
  };
  worker.onerror=()=>{ for(const entry of pending.values()) entry.reject(new Error('Storage worker failed')); pending.clear(); };
  const rpc=async(type:string,chunk?:ArrayBuffer)=>{
    const number=++serial;
    try {
      return await bounded(new Promise((resolve,reject)=>{
        pending.set(number,{resolve,reject});
        worker.postMessage({rpc:number,type,id,offset:cp.offset,hash:cp.hash,chunk},chunk?[chunk]:[]);
      }),null,30000);
    } finally { pending.delete(number); }
  };
  try { await rpc('init'); } catch(error) {
    try{await rpc('close');}catch{}worker.terminate();
    // Preserve integrity failures as integrity failures; never offer a fallback that
    // conceals a corrupt resume checkpoint.
    if(error instanceof Error && /checkpoint|verification|shorter/.test(error.message))throw error;
    throw new StorageUnavailableError('open-disk-storage',error);
  }
  const stop=()=>{worker.terminate(); for(const p of pending.values())p.reject(new Error('Storage closed'));pending.clear();};
  return {
    ...cp,
    async write(data){await rpc('write',data);},
    async checkpoint(offset,hash){
      // A storage failure must not advance the acknowledged checkpoint.
      check(validCheckpoint(offset,size,hash) && offset>=cp.offset,'Invalid checksum checkpoint');
      localStorage.setItem(key,JSON.stringify({offset,hash,size,time:Date.now(),algorithm:CHECKSUM_ALGORITHM}));
      cp={offset,hash};
    },
    async close(){
      try {
        await rpc('verify');
        await rpc('close');
        const root=await navigator.storage.getDirectory();
        const dir=await root.getDirectoryHandle('peerlink-transfers');
        const file=await (await dir.getFileHandle(id)).getFile();
        check(file.size===size,'Saved file size mismatch');
        await onDone(file); localStorage.removeItem(key);
      } finally {try{await rpc('close');}catch{}stop();}
    },
    async abort(preserve=false){
      try {await rpc(preserve?'close':'delete'); if(!preserve)localStorage.removeItem(key);}
      finally {stop();}
    },
  };
}
export function memorySink(size:number,onDone:(blob:Blob)=>void|Promise<void>,explicitMemoryChoice=false):Sink {
  const limit=explicitMemoryChoice?OPT_IN_RAM_LIMIT:MAX_RAM;
  check(Number.isSafeInteger(size) && size>=0 && size<=limit,`Memory download exceeds the ${limit / (1024*1024)} MiB limit.`);
  let chunks:ArrayBuffer[]=[], received=0;
  return {offset:0,hash:ZERO,
    async write(data){check(received+data.byteLength<=size && received+data.byteLength<=limit,'Memory download exceeded its declared size');chunks.push(data);received+=data.byteLength;},
    async checkpoint(){},
    async close(){await onDone(new Blob(chunks));chunks=[];},
    async abort(){chunks=[];},
  };
}
