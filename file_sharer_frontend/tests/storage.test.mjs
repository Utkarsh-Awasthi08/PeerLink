import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import {readFileSync} from 'node:fs';
import {StorageUnavailableError,canOfferMemoryDownload,OPT_IN_RAM_LIMIT} from '../src/lib/transfer/storagePolicy.mjs';
import {MAX_RAM,CHUNK,CHECKSUM_BLOCK,CHECKSUM_ALGORITHM,ZERO} from '../src/lib/transfer/protocol.mjs';

const source=readFileSync(new URL('../src/lib/transfer/storage.ts',import.meta.url),'utf8')
 .replace("'./protocol.mjs'",JSON.stringify(new URL('../src/lib/transfer/protocol.mjs',import.meta.url).href))
 .replace("'./storagePolicy.mjs'",JSON.stringify(new URL('../src/lib/transfer/storagePolicy.mjs',import.meta.url).href));
const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2020,module:ts.ModuleKind.ES2020}}).outputText;
const {diskSink,memorySink}=await import('data:text/javascript;base64,'+Buffer.from(js).toString('base64'));

test('Safari-style worker storage failure becomes an actionable error and terminates worker',async()=>{
 const originalWorker=Object.getOwnPropertyDescriptor(globalThis,'Worker');
 const originalStorage=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
 let stopped=false,closed=false,done=false;
 class FailedWorker {
  postMessage(m){
   queueMicrotask(()=>{
    if(m.type==='close')closed=true;
    this.onmessage({data:m.type==='init'
      ? {rpc:m.rpc,errorName:'UnknownError',error:'The operation failed for an unknown transient reason (e.g. out of memory).'}
      : {rpc:m.rpc}});
   });
  }
  terminate(){stopped=true;}
 }
 Object.defineProperty(globalThis,'Worker',{value:FailedWorker,configurable:true});
 Object.defineProperty(globalThis,'localStorage',{value:{getItem:()=>null},configurable:true});
 try {
   await assert.rejects(diskSink('a'.repeat(32),44*1024*1024,()=>done=true),error=>{
     assert.ok(error instanceof StorageUnavailableError);
     assert.equal(error.originalName,'UnknownError');
     assert.equal(error.operation,'open-disk-storage');
     assert.match(error.message,/regular browser window/);
     assert.match(error.detail,/transient/);
     return true;
   });
   assert.equal(stopped,true);assert.equal(closed,true);
   assert.equal(done,false,'Failure must not silently switch to memory or report success');
 }finally{
   if(originalWorker)Object.defineProperty(globalThis,'Worker',originalWorker);else delete globalThis.Worker;
   if(originalStorage)Object.defineProperty(globalThis,'localStorage',originalStorage);else delete globalThis.localStorage;
 }
});
test('default RAM cap stays 32 MiB; 41.6 MiB needs an explicit memory choice',async()=>{
 const size=Math.ceil(41.6*1024*1024);
 assert.equal(MAX_RAM,32*1024*1024);
 assert.throws(()=>memorySink(size,()=>{}),/32 MiB/);
 let result;
 const sink=memorySink(size,blob=>result=blob,true);
 const bytes=new Uint8Array(CHUNK).buffer;
 for(let offset=0;offset<size;offset+=CHUNK)
   await sink.write(bytes.slice(0,Math.min(CHUNK,size-offset)));
 await sink.close();
 assert.equal(result.size,size);
 assert.equal(sink.offset,0,'Memory downloads have no persistent resume checkpoint');
});
test('opt-in memory download never accepts files above 64 MiB or overrun data',async()=>{
 assert.equal(canOfferMemoryDownload(OPT_IN_RAM_LIMIT),true);
 assert.equal(canOfferMemoryDownload(OPT_IN_RAM_LIMIT+1),false);
 assert.equal(canOfferMemoryDownload(-1),false);
 assert.throws(()=>memorySink(OPT_IN_RAM_LIMIT+1,()=>{},true),/64 MiB/);
 const sink=memorySink(2,()=>{},true);
 await assert.rejects(sink.write(new Uint8Array(3).buffer),/declared size/);
});
test('memory cancellation discards buffered bytes',async()=>{
 let result;
 const sink=memorySink(5,blob=>result=blob,true);
 await sink.write(new Uint8Array(5).buffer);await sink.abort();
 await sink.close();assert.equal(result.size,0);
});
test('v6 disk checkpoints resume only matching algorithm and aligned offset; old partial records restart',async()=>{
 const originalWorker=Object.getOwnPropertyDescriptor(globalThis,'Worker');
 const originalStorage=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
 const id='a'.repeat(32),size=2*CHECKSUM_BLOCK+17,hash='1'.repeat(64);
 let value,init,workerPath,transferred;
 class MockWorker{
  constructor(path){workerPath=path;}
  postMessage(m,transfer=[]){
   if(m.type==='init')init=m;
   if(m.type==='write'){transferred=transfer[0]===m.chunk;structuredClone(m.chunk,{transfer});}
   queueMicrotask(()=>this.onmessage({data:{rpc:m.rpc}}));
  }
  terminate(){}
 }
 Object.defineProperty(globalThis,'Worker',{value:MockWorker,configurable:true});
 Object.defineProperty(globalThis,'localStorage',{value:{
  getItem:()=>JSON.stringify(value),setItem:(_,v)=>{value=JSON.parse(v);},removeItem:()=>{value=null;}
 },configurable:true});
 try{
  value={offset:CHECKSUM_BLOCK,hash,size,time:Date.now(),algorithm:"sha256-chain-1m-v1"};
  let sink=await diskSink(id,size,()=>{});
  assert.equal(workerPath,'/opfs-sync-writer-v6.worker.js');
  assert.equal(init.offset,0);assert.equal(init.hash,ZERO);
  const buffer=new ArrayBuffer(CHUNK);
  await sink.write(buffer);assert.equal(transferred,true);assert.equal(buffer.byteLength,0);
  await assert.rejects(sink.checkpoint(CHUNK,hash),/checkpoint/);
  await sink.checkpoint(CHECKSUM_BLOCK,hash);
  assert.equal(value.algorithm,CHECKSUM_ALGORITHM);
  await sink.abort(true);
  sink=await diskSink(id,size,()=>{});
  assert.equal(sink.offset,CHECKSUM_BLOCK);assert.equal(init.hash,hash);
  await sink.abort(true);
  value={...value,offset:CHECKSUM_BLOCK+CHUNK};
  sink=await diskSink(id,size,()=>{});
  assert.equal(sink.offset,0);
  await sink.abort();
 }finally{
   if(originalWorker)Object.defineProperty(globalThis,'Worker',originalWorker);else delete globalThis.Worker;
   if(originalStorage)Object.defineProperty(globalThis,'localStorage',originalStorage);else delete globalThis.localStorage;
 }
});
