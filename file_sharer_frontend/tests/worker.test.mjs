import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {webcrypto} from 'node:crypto';
import {chain,checksum,CHECKSUM_BLOCK,CHUNK,ZERO} from '../src/lib/transfer/protocol.mjs';
function worker(maxWrite=17) {
 let bytes=new Uint8Array(0),flushed=0,closed=0;
 const replies=new Map();
 const handle={
  getSize:()=>bytes.length,
  truncate(n){const next=new Uint8Array(n);next.set(bytes.subarray(0,n));bytes=next;},
  write(data,{at}){const count=Math.min(data.length,maxWrite);
   if(at+count>bytes.length)this.truncate(at+count);
   bytes.set(data.subarray(0,count),at);return count;},
  read(data,{at}){const count=Math.min(data.length,bytes.length-at);data.set(bytes.subarray(at,at+count));return count;},
  flush(){flushed++;},close(){closed++;},
 };
 const dir={getFileHandle:async()=>({createSyncAccessHandle:async()=>handle}),removeEntry:async()=>{bytes=new Uint8Array(0);}};
 const self={postMessage:m=>{replies.get(m.rpc)(m);}};
 const context=vm.createContext({self,navigator:{storage:{getDirectory:async()=>({getDirectoryHandle:async()=>dir})}},
   Uint8Array,crypto:webcrypto,Error,String,Array});
 vm.runInContext(readFileSync(new URL('../public/opfs-sync-writer-v6.worker.js',import.meta.url),'utf8'),context);
 let serial=0;
 return {get bytes(){return bytes;},get flushed(){return flushed;},get closed(){return closed;},
  rpc(type,extra={}){const rpc=++serial;return new Promise(resolve=>{replies.set(rpc,resolve);self.onmessage({data:{type,rpc,id:'a'.repeat(32),offset:0,hash:ZERO,...extra}});});}};
}
test('worker handles short writes fully and flushes before replying',async()=>{
 const w=worker();await w.rpc('init');
 const bytes=new Uint8Array(100).map((_,i)=>i);
 const reply=await w.rpc('write',{chunk:bytes.buffer});
 assert.equal(reply.error,undefined);assert.deepEqual(w.bytes,bytes);assert.ok(w.flushed>0);
 const hash=await chain(ZERO,bytes.buffer);
 assert.equal((await w.rpc('verify',{hash})).error,undefined);
 await w.rpc('close');assert.equal(w.closed,1);
});
test('worker rejects altered persisted partial file checkpoint',async()=>{
 const w=worker();await w.rpc('init');await w.rpc('write',{chunk:new Uint8Array([1,2,3]).buffer});await w.rpc('close');
 const reply=await w.rpc('init',{offset:3,hash:ZERO});
 assert.match(reply.error,/verification/);
 await w.rpc('close');
});
test('worker verifies final saved bytes rather than trusting an EOF',async()=>{
 const w=worker();await w.rpc('init');await w.rpc('write',{chunk:new Uint8Array([4]).buffer});
 assert.match((await w.rpc('verify',{hash:ZERO})).error,/integrity/);
 await w.rpc('delete');assert.equal(w.bytes.length,0);
});
test('worker truncates an interrupted checksum block and validates resumed bytes including short EOF',async()=>{
 const w=worker(CHUNK);
 const block=new Uint8Array(CHECKSUM_BLOCK).fill(123),tail=new Uint8Array(17).fill(42);
 const prefix=await checksum(new Blob([block]));
 const final=await checksum(new Blob([block,tail]));
 await w.rpc('init');
 assert.equal((await w.rpc('write',{chunk:block.buffer})).error,undefined);
 await w.rpc('write',{chunk:new Uint8Array(CHUNK).fill(99).buffer});
 await w.rpc('close');
 assert.equal(w.bytes.length,CHECKSUM_BLOCK+CHUNK);
 assert.equal((await w.rpc('init',{offset:CHECKSUM_BLOCK,hash:prefix})).error,undefined);
 assert.equal(w.bytes.length,CHECKSUM_BLOCK);
 await w.rpc('write',{chunk:tail.buffer});
 assert.equal((await w.rpc('verify',{hash:final})).error,undefined);
 w.bytes[CHECKSUM_BLOCK-1]^=1;
 assert.match((await w.rpc('verify',{hash:final})).error,/integrity/);
 await w.rpc('close');
});
