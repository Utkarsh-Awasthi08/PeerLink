import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {Transfer,VERSION,WINDOW_CHUNKS,WINDOW_BYTES,CHUNK,ZERO,chain,checksum,manifest,safeName,bounded} from '../src/lib/transfer/protocol.mjs';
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
 let sent=0,acked=options.offset||0,peak=0,done=false,error;const errors=[],acks=[];
 const item={...file,size:options.size??file.size};
 const out=sink(options.offset||0,options.hash||ZERO);
 let a,b;
 a=new Transfer(data=>{
   if(data instanceof ArrayBuffer){sent+=data.byteLength;peak=Math.max(peak,sent+(options.offset||0)-acked);}
   queueMicrotask(()=>b.input(data));
 },{sent:()=>done=true,error:e=>{error=e;errors.push(e);}},options.timeout??2000);
 b=new Transfer(data=>{
   const m=JSON.parse(data);
   if(m.type==='ack'){acks.push(m.offset);acked=m.offset;}
   queueMicrotask(()=>a.input(data));
 },{
   request(){},error:e=>{error=e;errors.push(e);},
 },options.timeout??2000,options.windowChunks??WINDOW_CHUNKS);
 const blob=new Blob([new Uint8Array(item.size).map((_,i)=>i%251)]);
 a.cb.request=req=>{a.task=a.sendFile(item,blob,req,options.paused).catch(e=>{error=e;});};
 return {a,b,item,out,blob,acks,get peak(){return peak;},get sent(){return sent;},get done(){return done;},get error(){return error;},errors,
  close(){a.close();b.close();void b.finishReceive(false).catch(()=>{});}};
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
test('slow receiver fills the 16-chunk window, never sends early ACK, and slides by committed bytes',async()=>{
 const p=pair({size:WINDOW_BYTES+CHUNK*3+7});let unlock,blocked=true;
 const original=p.out.write.bind(p.out);
 p.out.write=async data=>{
  if(blocked)await new Promise(r=>unlock=r);
  await original(data);
 };
 try{
  await p.b.receive(p.item,p.out);await until(()=>unlock && p.sent===WINDOW_BYTES);
  await sleep(25);
  assert.equal(p.sent,WINDOW_BYTES);assert.equal(p.out.committed,0);
  assert.equal(p.acks.length,0);assert.equal(p.b.queuedBinaryBytes,WINDOW_BYTES);
  // A completed write frees exactly one chunk of sender credit.
  const first=unlock;unlock=null;first();
  await until(()=>unlock && p.sent===WINDOW_BYTES+CHUNK);
  assert.deepEqual(p.acks,[CHUNK]);assert.equal(p.out.committed,CHUNK);
  blocked=false;unlock();await until(()=>p.done);
  assert.equal(p.peak,WINDOW_BYTES);assert.equal(p.sent,p.item.size);
  assert.equal(p.out.committed,p.item.size);assert.equal(p.out.closed,true);
  assert.deepEqual(Buffer.concat(p.out.bytes.map(b=>Buffer.from(b))),Buffer.from(await p.blob.arrayBuffer()));
 }finally{blocked=false;unlock?.();p.close();}
});
test('corruption fails checksum and never marks received or sent complete',async()=>{
 const p=pair();const write=p.a.send;
 p.a.send=data=>{if(data instanceof ArrayBuffer){const copy=data.slice(0);new Uint8Array(copy)[0]^=1;write(copy);}else write(data);};
 try{
  await p.b.receive(file,p.out);await until(()=>p.errors.length);
  assert.ok(p.errors.some(e=>/integrity/.test(e.message)));assert.equal(p.out.closed,false);assert.equal(p.done,false);
 }finally{p.close();}
});
test('short transfer EOF is rejected before closing destination',async()=>{
 const out=sink();const receiver=new Transfer(data=>{
  const m=JSON.parse(data);
  if(m.type==='cancel')queueMicrotask(()=>receiver.input(JSON.stringify({v:VERSION,type:'cancel_ack',id:m.id})));
 }, {error:e=>receiver.error=e});
 try{
  await receiver.receive(file,out);
  receiver.input(JSON.stringify({v:VERSION,type:'metadata',id:file.id,name:file.name,size:file.size,
   offset:0,algorithm:'sha256-chain-64k-v1',checksum:ZERO}));
  receiver.input(JSON.stringify({v:VERSION,type:'eof',id:file.id}));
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
 const task=sender.sendFile(item,blob,{id:item.id,index:0,offset:0,hash:ZERO,windowChunks:WINDOW_CHUNKS});
 await until(()=>sender.waiters.has('ready'));
 sender.input(JSON.stringify({v:VERSION,type:'ready',id:item.id,offset:0}));
 await until(()=>sender.waiters.has('ack'));
 await sender.cancel();await assert.rejects(task,/cancelled/);sender.close();
});
test('connection closure aborts waits, timeout is bounded',async()=>{
 const ac=new AbortController();const pending=bounded(new Promise(()=>{}),ac.signal,1000);
 ac.abort();await assert.rejects(pending,/cancelled/);
 await assert.rejects(bounded(new Promise(()=>{}),null,10),/timed out/);
 const sender=new Transfer(()=>{}, {},1000),item={...file,size:0};
 const task=sender.sendFile(item,new Blob([]),{id:item.id,index:0,offset:0,hash:ZERO,windowChunks:WINDOW_CHUNKS});
 await until(()=>sender.waiters.has('ready'));sender.close();await assert.rejects(task);
});
test('storage failure sends no ACK for unwritten bytes and discards partial',async()=>{
 const p=pair();p.out.write=async()=>{throw Error('Disk full');};
 try{await p.b.receive(file,p.out);await until(()=>p.errors.length);
  assert.equal(p.out.committed,0);assert.equal(p.out.closed,false);assert.equal(p.out.discarded,true);
 }finally{p.close();}
});
test('oversized peer data exceeds receive window and closes protocol',()=>{
 const t=new Transfer(()=>{}, {error:e=>t.error=e});t.input(new ArrayBuffer(CHUNK*4));
 assert.match(t.error.message,/window/);assert.equal(t.controller.signal.aborted,true);
});
test('connection interruption preserves the last committed checkpoint for a new transport',async()=>{
 const size=WINDOW_BYTES+CHUNK*3+7;
 const first=pair({size});
 let hold;
 const original=first.out.write.bind(first.out);
 let count=0;
 first.out.write=async data=>{
   if(++count===2)await new Promise(resolve=>hold=resolve);
   await original(data);
 };
 try{
   await first.b.receive(first.item,first.out);
   await until(()=>hold && first.sent>=WINDOW_BYTES);
   assert.equal(first.out.committed,CHUNK);
   const offset=first.out.committed,hash=first.out.digest;
   first.b.close();
   await first.b.finishReceive(false,true);
   assert.equal(first.out.preserved,true);
   first.a.close();hold();await first.a.task;
   assert.ok(first.sent>offset);
   const second=pair({offset,hash,size});
   try{
     await second.b.receive(second.item,second.out);await until(()=>second.done);
     assert.equal(second.sent,size-offset);
     assert.deepEqual(Buffer.concat([...first.out.bytes.slice(0,1),...second.out.bytes].map(b=>Buffer.from(b))),Buffer.from(await second.blob.arrayBuffer()));
     assert.equal(second.out.closed,true);
   }finally{second.close();}
 }finally{first.close();}
});
test('intentional session end bypasses queued disk work and is acknowledged immediately',()=>{
 let ended=false;
 const outgoing=[];
 const receiver=new Transfer(data=>outgoing.push(JSON.parse(data)),{end:()=>ended=true});
 receiver.queue=new Promise(()=>{}); // a simulated slow disk write
 receiver.input(JSON.stringify({v:VERSION,type:'session_end',token:crypto.randomUUID(),reason:'kick'}));
 assert.equal(ended,true);assert.equal(outgoing[0].type,'session_end_ack');
 receiver.close();
});
test('receiver can advertise a smaller window; sender obeys it',async()=>{
 const p=pair({size:CHUNK*6+3,windowChunks:2});let release;
 const original=p.out.checkpoint.bind(p.out);
 let blocked=true;
 p.out.checkpoint=async(n,h)=>{if(blocked)await new Promise(r=>release=r);await original(n,h);};
 try{
  await p.b.receive(p.item,p.out);
  await until(()=>release && p.sent===2*CHUNK);
  assert.deepEqual(p.acks,[]);
  assert.equal(p.out.committed,0);
  blocked=false;release();await until(()=>p.done);
  assert.equal(p.peak,2*CHUNK);assert.equal(p.out.committed,p.item.size);
 }finally{blocked=false;release?.();p.close();}
});
test('receiver rejects a seventeenth queued chunk while disk is stalled',async()=>{
 const item={...file,size:WINDOW_BYTES+CHUNK};
 const out=sink();let release;
 out.write=async()=>await new Promise(r=>release=r);
 const receiver=new Transfer(()=>{}, {error:e=>receiver.error=e});
 try{
  await receiver.receive(item,out);
  receiver.input(JSON.stringify({v:VERSION,type:'metadata',id:item.id,name:item.name,size:item.size,
   offset:0,algorithm:'sha256-chain-64k-v1',checksum:ZERO}));
  for(let n=0;n<WINDOW_CHUNKS;n++)receiver.input(new ArrayBuffer(CHUNK));
  await until(()=>release);
  assert.equal(receiver.queuedBinaryBytes,WINDOW_BYTES);
  receiver.input(new ArrayBuffer(CHUNK));
  assert.match(receiver.error.message,/window/);
  assert.equal(receiver.controller.signal.aborted,true);
  await receiver.finishReceive(false);
  assert.equal(out.committed,0);assert.equal(out.discarded,true);
 }finally{release?.();receiver.close();}
});
test('invalid ACK cannot free sender credit or claim unsent bytes',async()=>{
 const p=pair({size:WINDOW_BYTES+CHUNK*2});let release;
 p.out.write=async()=>await new Promise(r=>release=r);
 try{
  await p.b.receive(p.item,p.out);await until(()=>release && p.sent===WINDOW_BYTES);
  p.a.input(JSON.stringify({v:VERSION,type:'ack',id:p.item.id,offset:WINDOW_BYTES+CHUNK}));
  await until(()=>p.errors.length);
  await p.a.task;
  assert.match(p.errors[0].message,/Invalid acknowledged offset/);
  assert.equal(p.sent,WINDOW_BYTES);assert.equal(p.done,false);
  assert.equal(p.a.controller.signal.aborted,true);
 }finally{release?.();p.close();}
});
test('full window with no ACK times out and cannot emit EOF',async()=>{
 const p=pair({size:WINDOW_BYTES+CHUNK,timeout:100});let release,frames=[];
 const send=p.a.send;p.a.send=data=>{if(typeof data==='string')frames.push(JSON.parse(data).type);send(data);};
 p.out.write=async()=>await new Promise(r=>release=r);
 try{
  await p.b.receive(p.item,p.out);await until(()=>p.sent===WINDOW_BYTES);
  await p.a.task;
  assert.match(p.error.message,/timed out|cancelled/);
  assert.equal(p.sent,WINDOW_BYTES);assert.equal(frames.includes('eof'),false);
 }finally{release?.();p.close();}
});
test('receiver cancellation drains a full window and the same file can be requested again',async()=>{
 const p=pair({size:WINDOW_BYTES+CHUNK+5});let release;
 p.out.write=async()=>await new Promise(r=>release=r);
 try{
  await p.b.receive(p.item,p.out);await until(()=>release && p.sent===WINDOW_BYTES);
  await p.b.cancel();await p.a.task;
  assert.equal(p.out.discarded,true);assert.equal(p.out.committed,0);
  assert.equal(p.b.controller.signal.aborted,false);assert.equal(p.b.draining,null);
  assert.equal(p.a.controller.signal.aborted,false);
  release();
  const next=sink();
  await p.b.receive(p.item,next);await until(()=>p.done);
  assert.equal(next.committed,p.item.size);assert.equal(next.closed,true);
  assert.deepEqual(Buffer.concat(next.bytes.map(b=>Buffer.from(b))),Buffer.from(await p.blob.arrayBuffer()));
 }finally{release?.();p.close();}
});
test('sender cancellation aborts a blocked receiver write and leaves channel reusable',async()=>{
 const p=pair({size:WINDOW_BYTES+CHUNK});let release,cancelled=false;
 p.b.cb.cancel=()=>cancelled=true;
 p.out.write=async()=>await new Promise(r=>release=r);
 try{
  await p.b.receive(p.item,p.out);await until(()=>release && p.sent===WINDOW_BYTES);
  await p.a.cancel();await until(()=>cancelled);await p.a.task;
  assert.equal(p.out.discarded,true);assert.equal(p.out.committed,0);
  assert.equal(p.b.controller.signal.aborted,false);
  release();
  const next=sink();await p.b.receive(p.item,next);await until(()=>p.done);
  assert.equal(next.committed,p.item.size);assert.equal(next.closed,true);
 }finally{release?.();p.close();}
});
test('cancel without acknowledgement closes the unusable protocol instead of accepting a new request',async()=>{
 const item={...file,size:CHUNK};const out=sink();
 const receiver=new Transfer(()=>{}, {error:(e,fatal)=>{receiver.error=e;receiver.fatal=fatal;}},30);
 try{
  await receiver.receive(item,out);
  const cancelled=receiver.cancel();
  await assert.rejects(receiver.receive(item,sink()),/Another transfer/);
  await assert.rejects(cancelled,/Cancellation acknowledgement timed out/);
  assert.equal(receiver.controller.signal.aborted,true);
  assert.equal(receiver.fatal,true);assert.equal(out.discarded,true);
 }finally{receiver.close();}
});
test('receiver cannot claim completion before every chunk is committed',async()=>{
 const p=pair({size:CHUNK*3+5});let release,frames=[];
 const send=p.a.send;p.a.send=data=>{if(typeof data==='string')frames.push(JSON.parse(data).type);send(data);};
 p.out.write=async()=>await new Promise(r=>release=r);
 try{
  await p.b.receive(p.item,p.out);await until(()=>release && p.sent===p.item.size);
  assert.equal(p.out.committed,0);assert.equal(frames.includes('eof'),false);
  p.a.input(JSON.stringify({v:VERSION,type:'complete',id:p.item.id,offset:p.item.size}));
  await until(()=>p.errors.length);
  assert.match(p.errors[0].message,/Unexpected acknowledgement/);
  assert.equal(p.done,false);
 }finally{release?.();p.close();}
});
test('old protocol version is rejected before processing a manifest',async()=>{
 let manifest=false,error,fatal;
 const receiver=new Transfer(()=>{}, {manifest:()=>manifest=true,error:(e,f)=>{error=e;fatal=f;}});
 try{
  receiver.input(JSON.stringify({v:3,type:'manifest',files:[file]}));
  await until(()=>error);
  assert.match(error.message,/Unsupported transfer protocol/);
  assert.equal(fatal,true);assert.equal(manifest,false);assert.equal(receiver.controller.signal.aborted,true);
 }finally{receiver.close();}
});
test('zero-byte file verifies and completes without requiring a data ACK',async()=>{
 const p=pair({size:0});
 try{
  await p.b.receive(p.item,p.out);await until(()=>p.done);
  assert.equal(p.sent,0);assert.equal(p.out.closed,true);
 }finally{p.close();}
});
test('pause stops replenishing window but already-sent chunks can commit; resume finishes',async()=>{
 let paused=false,release,blocked=true;
 const p=pair({size:WINDOW_BYTES+CHUNK*2+5,paused:()=>paused});
 const write=p.out.write.bind(p.out);
 p.out.write=async data=>{if(blocked)await new Promise(r=>release=r);await write(data);};
 try{
  await p.b.receive(p.item,p.out);await until(()=>release && p.sent===WINDOW_BYTES);
  paused=true;p.a.emit({type:'pause'});
  blocked=false;release();
  await until(()=>p.out.committed===WINDOW_BYTES);
  assert.equal(p.sent,WINDOW_BYTES);assert.equal(p.done,false);
  paused=false;p.a.emit({type:'resume'});
  await until(()=>p.done);
  assert.equal(p.sent,p.item.size);assert.equal(p.out.closed,true);
 }finally{paused=false;blocked=false;release?.();p.close();}
});
test('tiny control frames cannot create an unbounded receive queue',()=>{
 const receiver=new Transfer(()=>{}, {error:e=>receiver.error=e});
 receiver.queue=new Promise(()=>{});
 for(let i=0;i<65;i++)receiver.input(' ');
 assert.equal(receiver.queuedControlFrames,64);
 assert.equal(receiver.controller.signal.aborted,true);
 assert.match(receiver.error.message,/window/);
});
test('invalid receiver window cannot cause sender to emit file bytes',async()=>{
 for(const windowChunks of [0,WINDOW_CHUNKS+1,1.5,undefined]){
  const sender=new Transfer(()=>{throw Error('Unexpected send');});
  try{
   const item={...file,size:CHUNK};
   await assert.rejects(sender.sendFile(item,new Blob([new Uint8Array(CHUNK)]),
    {id:item.id,index:item.index,offset:0,hash:ZERO,windowChunks}),/Invalid transfer request/);
  }finally{sender.close();}
 }
});
