// The actual v6 protocol with one versus sixteen advertised chunks.
// Simulated ordered delivery with a fixed per-direction delay; no real network,
// browser, filesystem or bandwidth cap. Timings are illustrative, not field results.
import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { Transfer, CHUNK, WINDOW_CHUNKS, ZERO } from '../src/lib/transfer/protocol.mjs';

const SIZE=4*1024*1024;
const bytes=Buffer.alloc(SIZE);
for(let i=0;i<SIZE;i++)bytes[i]=i%251;
const source=new Blob([bytes]);
const file={id:'a'.repeat(32),index:0,name:'benchmark.bin',size:SIZE};
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

async function measure(rtt,windowChunks,diskMs=2) {
  let sender,receiver,sent=0,acked=0,peak=0,start=0,lastAck=0,resolve,reject;
  const timers=new Set();
  const done=new Promise((res,rej)=>{resolve=res;reject=rej;});
  const completeBytes=Buffer.alloc(SIZE);
  let written=0,committed=0,closed=false;
  const deliver=(target,data,before=()=>{})=>{
    const timer=setTimeout(()=>{timers.delete(timer);before();target().input(data);},rtt/2);
    timers.add(timer);
  };
  const sink={offset:0,hash:ZERO,
    async write(data){if(diskMs)await delay(diskMs);Buffer.from(data).copy(completeBytes,written);written+=data.byteLength;},
    async checkpoint(offset){committed=offset;},
    async close(){assert.equal(committed,SIZE);assert.ok(completeBytes.equals(bytes));closed=true;},
    async abort(){},
  };
  sender=new Transfer(data=>{
    if(typeof data!=='string'){
      if(!start)start=performance.now();
      sent+=data.byteLength;peak=Math.max(peak,sent-acked);
      assert.ok(sent-acked<=windowChunks*CHUNK,'Sender exceeded its advertised window');
    }
    deliver(()=>receiver,data);
  },{request:req=>void sender.sendFile(file,source,req).catch(reject),sent:resolve,error:reject},10000);
  receiver=new Transfer(data=>{
    const msg=JSON.parse(data);
    deliver(()=>sender,data,()=>{
      if(msg.type==='ack') {
        assert.ok(msg.offset<=written,'ACK advanced beyond written bytes');
        acked=msg.offset;if(acked===SIZE)lastAck=performance.now();
      }
    });
  },{error:reject},10000,windowChunks);
  const begin=performance.now();
  try{
    await receiver.receive(file,sink);
    await done;
    assert.equal(closed,true);assert.equal(acked,SIZE);
    return {goodput:SIZE/1048576/((lastAck-start)/1000),endToEnd:performance.now()-begin,peak};
  }finally{sender.close();receiver.close();await receiver.finishReceive(false);for(const timer of timers)clearTimeout(timer);}
}

console.log(`4 MiB file, ${CHUNK/1024} KiB chunks, 2 ms simulated write delay per chunk.`);
console.log('RTT | 1 chunk MiB/s | 16 chunks MiB/s | speedup | peak outstanding bytes');
for(const rtt of [10,50,100]){
  const one=await measure(rtt,1),many=await measure(rtt,WINDOW_CHUNKS);
  console.log(`${rtt} ms | ${one.goodput.toFixed(2)} | ${many.goodput.toFixed(2)} | ${(many.goodput/one.goodput).toFixed(1)}x | ${many.peak}`);
}
