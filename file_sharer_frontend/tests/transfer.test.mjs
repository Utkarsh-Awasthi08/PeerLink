import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {Transfer,CHUNK,ZERO,chain,checksum,manifest,safeName,bounded} from '../src/lib/transfer/protocol.mjs';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const until=async f=>{for(let i=0;i<100;i++){if(f())return;await sleep(5);}throw Error('Test condition timed out');};
const file={id:'a'.repeat(32),index:0,name:'example.bin',size:CHUNK*2+7};
function sink(offset=0,hash=ZERO) {
 return {offset,hash,bytes:[],committed:offset,closed:false,discarded:false,
  async write(data){this.bytes.push(new Uint8Array(data));},
  async checkpoint(n,h){this.committed=n;this.digest=h;},
  async close(){this.closed=true;},
  async abort(preserve){this.discarded=!preserve;this.preserved=preserve;},
 };
}
function pair(options={}) {
 let sent=0,done=false,error;const errors=[];
 const out=sink(options.offset||0,options.hash||ZERO);
 let a,b;
 a=new Transfer(data=>{
   if(data instanceof ArrayBuffer)sent+=data.byteLength;
   queueMicrotask(()=>b.input(data));
 },{sent:()=>done=true,error:e=>{error=e;errors.push(e);}},2000);
 b=new Transfer(data=>queueMicrotask(()=>a.input(data)),{
   request(){},error:e=>{error=e;errors.push(e);},
 },2000);
 const blob=new Blob([new Uint8Array(file.size).map((_,i)=>i%251)]);
 a.cb.request=req=>{a.task=a.sendFile(file,blob,req).catch(e=>{error=e;});};
 return {a,b,out,blob,get sent(){return sent;},get done(){return done;},get error(){return error;},errors,
  close(){a.close();b.close();void b.finishReceive(false);}};
}
test('SHA256 chain agrees with independent Node crypto and covers empty files',async()=>{
 const chunk=new Uint8Array([1,2,3]).buffer;
 const expected=createHash('sha256').update(Buffer.alloc(32)).update(Buffer.from(chunk)).digest('hex');
 assert.equal(await chain(ZERO,chunk),expected);
 assert.equal(await checksum(new Blob([])),ZERO);
});
test('reject dangerous names, negative sizes, duplicate ids, and destination collisions',()=>{
 for(const name of ['../secret','a/b','a\\b','CON','x\0.txt','a.'])assert.throws(()=>safeName(name));
 assert.throws(()=>manifest([{...file,size:-1}]));
 assert.throws(()=>manifest([file,{...file,index:1}]));
 assert.throws(()=>manifest([file,{...file,index:1,id:'b'.repeat(32),name:'EXAMPLE.bin'}]));
 assert.equal(manifest([file])[0].name,file.name);
});
test('successful transfer waits for committed writes then verifies and closes',async()=>{
 const p=pair();try{
  await p.b.receive(file,p.out);await until(()=>p.done);
  assert.equal(p.error,undefined);assert.equal(p.out.committed,file.size);assert.equal(p.out.closed,true);
  assert.equal(p.sent,file.size);
 }finally{p.close();}
});
test('slow receiver cannot build more than one binary chunk in flight',async()=>{
 const p=pair();let unlock;
 p.out.write=async()=>await new Promise(r=>unlock=r);
 try{
  await p.b.receive(file,p.out);await until(()=>unlock);
  await sleep(30);assert.equal(p.sent,CHUNK);assert.equal(p.out.committed,0);
  p.b.close();unlock();await p.a.cancel();await p.a.task;
 }finally{p.close();}
});
test('corruption fails checksum and never marks received or sent complete',async()=>{
 const p=pair();const write=p.a.send;
 p.a.send=data=>{if(data instanceof ArrayBuffer){const copy=data.slice(0);new Uint8Array(copy)[0]^=1;write(copy);}else write(data);};
 try{
  await p.b.receive(file,p.out);await until(()=>p.error);
  assert.ok(p.errors.some(e=>/integrity/.test(e.message)));assert.equal(p.out.closed,false);assert.equal(p.done,false);
 }finally{p.close();}
});
test('short transfer EOF is rejected before closing destination',async()=>{
 const out=sink();const receiver=new Transfer(()=>{}, {error:e=>receiver.error=e});
 try{
  await receiver.receive(file,out);
  receiver.input(JSON.stringify({v:3,type:'metadata',id:file.id,name:file.name,size:file.size,
   offset:0,algorithm:'sha256-chain-64k-v1',checksum:ZERO}));
  receiver.input(JSON.stringify({v:3,type:'eof',id:file.id}));
  await until(()=>receiver.error);assert.equal(out.closed,false);assert.equal(out.discarded,true);
 }finally{receiver.close();}
});
test('resume starts at committed offset, validates prefix and sends only remainder',async()=>{
 const blob=new Blob([new Uint8Array(file.size).map((_,i)=>i%251)]);
 const prefix=await chain(ZERO,await blob.slice(0,CHUNK).arrayBuffer());
 const p=pair({offset:CHUNK,hash:prefix});
 try{
  await p.b.receive(file,p.out);await until(()=>p.done);
  assert.equal(p.sent,file.size-CHUNK);assert.equal(p.out.closed,true);
 }finally{p.close();}
});
test('wrong resume checkpoint is refused',async()=>{
 const p=pair({offset:CHUNK,hash:ZERO});
 try{
  await p.b.receive(file,p.out);await until(()=>p.error);
  assert.match(p.error.message,/checkpoint/);assert.equal(p.sent,0);
 }finally{p.close();}
});
test('cancelling an ACK wait terminates sender promptly',async()=>{
 const sender=new Transfer(()=>{}, {},1000);
 const blob=new Blob([new Uint8Array(8)]), item={...file,size:8};
 const task=sender.sendFile(item,blob,{id:item.id,index:0,offset:0,hash:ZERO});
 await until(()=>sender.waiters.has('ready'));
 sender.input(JSON.stringify({v:3,type:'ready',id:item.id,offset:0}));
 await until(()=>sender.waiters.has('ack'));
 await sender.cancel();await assert.rejects(task,/cancelled/);sender.close();
});
test('connection closure aborts waits, timeout is bounded',async()=>{
 const ac=new AbortController();const pending=bounded(new Promise(()=>{}),ac.signal,1000);
 ac.abort();await assert.rejects(pending,/cancelled/);
 await assert.rejects(bounded(new Promise(()=>{}),null,10),/timed out/);
 const sender=new Transfer(()=>{}, {},1000),item={...file,size:0};
 const task=sender.sendFile(item,new Blob([]),{id:item.id,index:0,offset:0,hash:ZERO});
 await until(()=>sender.waiters.has('ready'));sender.close();await assert.rejects(task);
});
test('storage failure sends no ACK for unwritten bytes and discards partial',async()=>{
 const p=pair();p.out.write=async()=>{throw Error('Disk full');};
 try{await p.b.receive(file,p.out);await until(()=>p.error);
  assert.equal(p.out.committed,0);assert.equal(p.out.closed,false);assert.equal(p.out.discarded,true);
 }finally{p.close();}
});
test('oversized peer data exceeds receive window and closes protocol',()=>{
 const t=new Transfer(()=>{}, {error:e=>t.error=e});t.input(new ArrayBuffer(CHUNK*4));
 assert.match(t.error.message,/window/);assert.equal(t.controller.signal.aborted,true);
});
test('connection interruption preserves the last committed checkpoint for a new transport',async()=>{
 const first=pair();
 let hold;
 const original=first.out.write.bind(first.out);
 let count=0;
 first.out.write=async data=>{
   if(++count===2)await new Promise(resolve=>hold=resolve);
   await original(data);
 };
 try{
   await first.b.receive(file,first.out);
   await until(()=>hold);
   assert.equal(first.out.committed,CHUNK);
   const offset=first.out.committed,hash=first.out.digest;
   first.b.close();
   await first.b.finishReceive(false,true);
   assert.equal(first.out.preserved,true);
   first.a.close();hold();await first.a.task;
   const second=pair({offset,hash});
   try{
     await second.b.receive(file,second.out);await until(()=>second.done);
     assert.equal(second.sent,file.size-offset);
     assert.equal(second.out.closed,true);
   }finally{second.close();}
 }finally{first.close();}
});
test('intentional session end bypasses queued disk work and is acknowledged immediately',()=>{
 let ended=false;
 const outgoing=[];
 const receiver=new Transfer(data=>outgoing.push(JSON.parse(data)),{end:()=>ended=true});
 receiver.queue=new Promise(()=>{}); // a simulated slow disk write
 receiver.input(JSON.stringify({v:3,type:'session_end',token:crypto.randomUUID(),reason:'kick'}));
 assert.equal(ended,true);assert.equal(outgoing[0].type,'session_end_ack');
 receiver.close();
});
