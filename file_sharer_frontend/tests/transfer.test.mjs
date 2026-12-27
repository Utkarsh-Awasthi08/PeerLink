import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {Transfer,VERSION,WINDOW_CHUNKS,WINDOW_BYTES,CHUNK,selectChunkSize,CHECKSUM_BLOCK,CHECKSUM_ALGORITHM,ZERO,chain,checksum,manifest,safeName,bounded} from '../src/lib/transfer/protocol.mjs';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(f,attempts=100)=>{for(let i=0;i<attempts;i++){if(f())return;await sleep(5);}throw Error('Test condition timed out');};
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
 },{sent:()=>done=true,error:e=>{error=e;errors.push(e);}},options.timeout??2000,WINDOW_CHUNKS,options.getSendLimit??(()=>CHUNK));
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
test('source is read once in 4 MiB blocks; streaming starts before the second block finishes hashing',async()=>{
 const p=pair({size:CHECKSUM_BLOCK*2+17}),senderProgress=[],receiverProgress=[],reads=[];
 let releaseSecond;
 const slowSource={size:p.blob.size,slice(...args){
  const part=p.blob.slice(...args);
  reads.push(args);
  return {async arrayBuffer(){if(args[0]===0)await sleep(550);
   if(args[0]===CHECKSUM_BLOCK)await new Promise(r=>releaseSecond=r);return part.arrayBuffer();}};
 }};
 p.a.cb.request=req=>{p.a.task=p.a.sendFile(p.item,slowSource,req);};
 p.a.cb.preparing=progress=>senderProgress.push(progress);
 p.b.cb.preparing=progress=>receiverProgress.push(progress);
 try{
  await p.b.receive(p.item,p.out);await until(()=>p.a.task);
  await until(()=>releaseSecond,300);
  assert.equal(p.sent,CHECKSUM_BLOCK);assert.equal(p.done,false);
  assert.equal(reads.length,2);assert.ok(senderProgress.some(x=>x.checkedBytes===CHECKSUM_BLOCK && !x.complete));
  releaseSecond();await p.a.task;
  assert.equal(p.done,true);
  assert.deepEqual(reads,[[0,CHECKSUM_BLOCK],[CHECKSUM_BLOCK,2*CHECKSUM_BLOCK],[2*CHECKSUM_BLOCK,p.item.size]]);
  assert.deepEqual(receiverProgress,senderProgress);
  assert.equal(senderProgress[0].checkedBytes,0);
  assert.ok(senderProgress.some(x=>x.checkedBytes>0 && x.checkedBytes<p.item.size && !x.complete));
  const last=senderProgress.at(-1);
  assert.equal(last.complete,true);assert.equal(last.checkedBytes,p.item.size);
  assert.equal(last.totalBytes,p.item.size);assert.ok(last.elapsedMs>=500);
  assert.equal(p.out.digest,await checksum(p.blob));
 }finally{releaseSecond?.();p.close();}
});
test('empty file reports completed checksum even without any binary chunks',async()=>{
 const p=pair({size:0}),progress=[];
 p.b.cb.preparing=value=>progress.push(value);
 try{
  await p.b.receive(p.item,p.out);await until(()=>p.done);
  assert.equal(p.sent,0);assert.equal(progress[0].complete,false);
  assert.equal(progress.at(-1).complete,true);assert.equal(progress.at(-1).totalBytes,0);
 }finally{p.close();}
});
test('cancel during source checksum never reports completed progress or sends file bytes',async()=>{
 const p=pair(),progress=[];
 let release;
 const pending=new Promise(resolve=>{release=resolve;});
 p.a.cb.request=req=>{p.a.task=p.a.sendFile(p.item,{size:p.blob.size,slice(){return {arrayBuffer:()=>pending};}},req).catch(e=>e);};
 p.b.cb.preparing=value=>progress.push(value);
 try{
  await p.b.receive(p.item,p.out);await until(()=>progress.length);
  await p.b.cancel();assert.match((await p.a.task).message,/cancelled/);
  assert.equal(p.sent,0);assert.equal(progress.some(x=>x.complete),false);
 }finally{release(new ArrayBuffer(CHUNK));p.close();}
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
  assert.deepEqual(p.acks,[CHUNK]);assert.equal(p.out.committed,0,'Partial checksum block is not a resume checkpoint');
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
   offset:0,algorithm:CHECKSUM_ALGORITHM,prefixHash:ZERO,chunkSize:CHUNK}));
  receiver.input(JSON.stringify({v:VERSION,type:'eof',id:file.id,checksum:ZERO}));
  await until(()=>receiver.error);assert.equal(out.closed,false);assert.equal(out.discarded,true);
 }finally{receiver.close();}
});
test('resume starts at committed offset, validates prefix and sends only remainder',async()=>{
 const size=CHECKSUM_BLOCK+CHUNK+7;
 const blob=new Blob([new Uint8Array(size).map((_,i)=>i%251)]);
 const prefix=await checksum(blob.slice(0,CHECKSUM_BLOCK));
 const p=pair({offset:CHECKSUM_BLOCK,hash:prefix,size});
 try{
  await p.b.receive(p.item,p.out);await until(()=>p.done);
  assert.equal(p.sent,size-CHECKSUM_BLOCK);assert.equal(p.out.closed,true);
  assert.equal(p.out.digest,await checksum(blob));
 }finally{p.close();}
});
test('wrong resume checkpoint is refused',async()=>{
 const p=pair({offset:CHECKSUM_BLOCK,hash:ZERO,size:CHECKSUM_BLOCK+7});
 try{
  await p.b.receive(p.item,p.out);await until(()=>p.error);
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
   if(++count===CHECKSUM_BLOCK/CHUNK+2)await new Promise(resolve=>hold=resolve);
   await original(data);
 };
 try{
   await first.b.receive(first.item,first.out);
   await until(()=>hold && first.sent>=WINDOW_BYTES);
   assert.equal(first.out.committed,CHECKSUM_BLOCK);
   assert.ok(first.acks.at(-1)>first.out.committed,'Bytes past the checkpoint can be acknowledged but will be replayed');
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
     assert.deepEqual(Buffer.concat([...first.out.bytes.slice(0,offset/CHUNK),...second.out.bytes].map(b=>Buffer.from(b))),Buffer.from(await second.blob.arrayBuffer()));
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
 const original=p.out.write.bind(p.out);
 let blocked=true;
 p.out.write=async(data)=>{if(blocked)await new Promise(r=>release=r);await original(data);};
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
   offset:0,algorithm:CHECKSUM_ALGORITHM,prefixHash:ZERO,chunkSize:CHUNK}));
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
  receiver.input(JSON.stringify({v:5,type:'manifest',files:[file]}));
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

test('4 MiB chain matches independent crypto across complete and partial blocks',async()=>{
 const raw=Buffer.alloc(CHECKSUM_BLOCK*2+17,0xa5);
 let expected=Buffer.alloc(32);
 for(let offset=0;offset<raw.length;offset+=CHECKSUM_BLOCK)
   expected=createHash('sha256').update(expected).update(raw.subarray(offset,offset+CHECKSUM_BLOCK)).digest();
 assert.equal(await checksum(new Blob([raw])),expected.toString('hex'));
});
test('the final ACK of a block waits for its durable checkpoint',async()=>{
 const p=pair({size:CHECKSUM_BLOCK+CHUNK,windowChunks:2});
 let unlock;
 const original=p.out.checkpoint.bind(p.out);
 p.out.checkpoint=async(n,h)=>{
   if(n===CHECKSUM_BLOCK)await new Promise(r=>unlock=r);
   await original(n,h);
 };
 try{
  await p.b.receive(p.item,p.out);await until(()=>unlock);
  assert.equal(p.acks.at(-1),CHECKSUM_BLOCK-CHUNK);
  assert.equal(p.out.committed,0);
  assert.ok(p.peak<=2*CHUNK);
  assert.equal(p.b.receiving.block.byteLength,CHECKSUM_BLOCK);
  unlock();await until(()=>p.done);
  assert.equal(p.out.committed,p.item.size);
 }finally{unlock?.();p.close();}
});
test('disk writers may detach incoming network buffers without affecting validation or ACK offsets',async()=>{
 const p=pair({size:CHECKSUM_BLOCK+17});
 p.out.write=async data=>p.out.bytes.push(new Uint8Array(structuredClone(data,{transfer:[data]})));
 try{
  await p.b.receive(p.item,p.out);await until(()=>p.done);
  assert.equal(p.acks.at(-1),p.item.size);
  assert.equal(p.out.digest,await checksum(p.blob));
  assert.deepEqual(Buffer.concat(p.out.bytes.map(b=>Buffer.from(b))),Buffer.from(await p.blob.arrayBuffer()));
 }finally{p.close();}
});
test('mid-block checkpoints are rejected; a fully received short tail can resume without replay',async()=>{
 const p=pair({size:CHECKSUM_BLOCK+17});
 try{
  const invalid=sink(CHUNK,ZERO);
  await assert.rejects(p.b.receive(p.item,invalid),/checkpoint/);
  await assert.rejects(p.a.sendFile(p.item,p.blob,{...p.item,offset:CHUNK,hash:ZERO,windowChunks:16}),/checkpoint/);
  const digest=await checksum(p.blob);
  const restored=sink(p.item.size,digest);
  await p.b.receive(p.item,restored);await until(()=>p.done);
  assert.equal(p.sent,0);assert.equal(restored.closed,true);
 }finally{p.close();}
});
test('a virtual 1.5 GiB source never reads ahead beyond the bounded window plus one hash block',async()=>{
 const p=pair({size:0,windowChunks:2});
 const item={...p.item,size:1536*1024*1024};
 const reads=[];let unlock;
 const source={size:item.size,slice(start,end){
  reads.push([start,end]);
  return {arrayBuffer:async()=>new ArrayBuffer(end-start)};
 }};
 p.out.write=async()=>{await new Promise(r=>unlock=r);};
 p.a.cb.request=r=>{p.a.task=p.a.sendFile(item,source,r).catch(e=>e);};
 try{
  await p.b.receive(item,p.out);await until(()=>unlock && p.sent===2*CHUNK);
  await sleep(30);
  assert.deepEqual(reads,[[0,CHECKSUM_BLOCK]]);
  assert.equal(p.b.receiving.block.byteLength,CHECKSUM_BLOCK);
  assert.equal(p.b.queuedBinaryBytes,2*CHUNK);
  assert.ok(p.peak<=2*CHUNK);
  await p.b.cancel();assert.match((await p.a.task).message,/cancelled/);
  assert.equal(p.out.discarded,true);
 }finally{unlock?.();p.close();}
});

test('v6 prefers 256 KiB but falls back to a supported checksum-aligned message size',()=>{
 assert.equal(CHUNK,256*1024);
 assert.equal(CHECKSUM_BLOCK,4*1024*1024);
 assert.equal(WINDOW_BYTES,CHECKSUM_BLOCK);
 for(const [limit,expected] of [[Infinity,CHUNK],[CHUNK,CHUNK],[CHUNK-1,128*1024],[65536,65536],[48000,32768],[16384,16384],[undefined,65536],[NaN,65536]]){
  assert.equal(selectChunkSize(limit),expected);
  assert.equal(CHECKSUM_BLOCK%expected,0);
 }
 assert.throws(()=>selectChunkSize(16000),/message size too small/);
});
test('64 KiB fallback bounds the sliding window and validates ACKs and a 4 MiB checksum',async()=>{
 const smaller=64*1024,p=pair({size:CHECKSUM_BLOCK+17,getSendLimit:()=>smaller});
 let release,blocked=true;const write=p.out.write.bind(p.out);
 p.out.write=async data=>{if(blocked)await new Promise(r=>release=r);await write(data);};
 const selected=[];p.a.cb.chunkSize=bytes=>selected.push(bytes);p.b.cb.chunkSize=bytes=>selected.push(bytes);
 try{
  await p.b.receive(p.item,p.out);
  await until(()=>release && p.sent===16*smaller);
  assert.equal(p.b.queuedBinaryBytes,16*smaller);
  assert.equal(p.acks.length,0);
  assert.deepEqual(selected,[smaller,smaller]);
  blocked=false;release();
  await until(()=>p.done,300);
  assert.equal(p.peak,16*smaller);
  assert.equal(p.acks.at(-1),p.item.size);
  assert.equal(p.out.bytes.length,65);
  assert.equal(p.out.bytes.at(-1).byteLength,17);
  assert.equal(p.out.digest,await checksum(p.blob));
 }finally{blocked=false;release?.();p.close();}
});
test('a 4 MiB checkpoint can resume using a different network chunk size',async()=>{
 const size=CHECKSUM_BLOCK+CHUNK+17;
 const bytes=new Uint8Array(size).map((_,i)=>i%251);
 const prefix=await checksum(new Blob([bytes.subarray(0,CHECKSUM_BLOCK)]));
 const p=pair({size,offset:CHECKSUM_BLOCK,hash:prefix,getSendLimit:()=>128*1024});
 try{
  await p.b.receive(p.item,p.out);await until(()=>p.done,300);
  assert.equal(p.sent,CHUNK+17);
  assert.deepEqual(p.out.bytes.map(b=>b.byteLength),[128*1024,128*1024,17]);
  assert.equal(p.out.digest,await checksum(p.blob));
 }finally{p.close();}
});
test('larger file chunks do not relax the text control-message limit',()=>{
 const t=new Transfer(()=>{}, {error:e=>t.error=e});
 t.input(' '.repeat(40000));
 assert.equal(t.controller.signal.aborted,true);
 assert.match(t.error.message,/window/);
});
test('invalid unaligned metadata chunk size is rejected before writing',async()=>{
 const out=sink(),receiver=new Transfer(data=>{
  const m=JSON.parse(data);
  if(m.type==='cancel')queueMicrotask(()=>receiver.input(JSON.stringify({v:VERSION,type:'cancel_ack',id:m.id})));
 },{error:e=>receiver.error=e});
 try{
  await receiver.receive(file,out);
  receiver.input(JSON.stringify({v:VERSION,type:'metadata',id:file.id,name:file.name,size:file.size,
    offset:0,algorithm:CHECKSUM_ALGORITHM,prefixHash:ZERO,chunkSize:200000}));
  await until(()=>receiver.error);
  assert.match(receiver.error.message,/Invalid transfer metadata/);
  assert.equal(out.bytes.length,0);assert.equal(out.discarded,true);
 }finally{receiver.close();}
});
