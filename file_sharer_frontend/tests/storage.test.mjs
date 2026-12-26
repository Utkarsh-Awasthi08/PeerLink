import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import {readFileSync} from 'node:fs';
import {StorageUnavailableError,canOfferMemoryDownload,OPT_IN_RAM_LIMIT} from '../src/lib/transfer/storagePolicy.mjs';
import {MAX_RAM,CHUNK} from '../src/lib/transfer/protocol.mjs';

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
