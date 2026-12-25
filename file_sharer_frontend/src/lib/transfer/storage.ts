import { bounded, CHUNK, MAX_RAM, ZERO, check } from './protocol.mjs';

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
    if(value && value.size===size && Date.now()-value.time<86400000 && value.offset<=size
      && Number.isSafeInteger(value.offset) && value.offset>=0
      && (value.offset%CHUNK===0 || value.offset===size) && /^[a-f0-9]{64}$/.test(value.hash)) cp=value;
  } catch {}
  const worker=new Worker('/opfs-sync-writer.worker.js');
  let serial=0;
  const pending=new Map<number,{resolve:(value:unknown)=>void;reject:(reason:Error)=>void}>();
  worker.onmessage=e=>{
    const entry=pending.get(e.data.rpc); if(!entry)return; pending.delete(e.data.rpc);
    e.data.error ? entry.reject(new Error(e.data.error)) : entry.resolve(e.data.result);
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
  try { await rpc('init'); } catch(e) {try{await rpc('close');}catch{}worker.terminate();throw e;}
  const stop=()=>{worker.terminate(); for(const p of pending.values())p.reject(new Error('Storage closed'));pending.clear();};
  return {
    ...cp,
    async write(data){await rpc('write',data.slice(0));},
    async checkpoint(offset,hash){
      // A storage failure must not advance the acknowledged checkpoint.
      localStorage.setItem(key,JSON.stringify({offset,hash,size,time:Date.now()}));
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
export function memorySink(size:number,onDone:(blob:Blob)=>void|Promise<void>):Sink {
  check(size<=MAX_RAM,'Disk streaming is unavailable. RAM downloads are limited to 32 MiB.');
  let chunks:ArrayBuffer[]=[];
  return {offset:0,hash:ZERO,
    async write(data){chunks.push(data);},
    async checkpoint(){},
    async close(){await onDone(new Blob(chunks));chunks=[];},
    async abort(){chunks=[];},
  };
}
