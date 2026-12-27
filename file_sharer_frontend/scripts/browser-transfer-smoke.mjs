// Local-only integration test using a real Chromium data channel and OPFS worker.
// Usage: PEERLINK_BROWSER_MANUAL=1 node scripts/browser-transfer-smoke.mjs
// Or: CHROME_BIN="/path/to/chrome" node scripts/browser-transfer-smoke.mjs
// Uses the application's WebRTC configuration and local in-memory signaling.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root=fileURLToPath(new URL('../',import.meta.url));
const defaultChrome=process.platform==='darwin'
 ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/chromium';
const chrome=process.env.CHROME_BIN||defaultChrome;
const manual=process.env.PEERLINK_BROWSER_MANUAL==='1';
if(!manual && !existsSync(chrome))throw new Error('Set CHROME_BIN to the path of an installed Chromium or Chrome executable.');
const profile=mkdtempSync(path.join(os.tmpdir(),'peerlink-chromium-smoke-'));
const jsFiles=new Map([
 ['/protocol.mjs','src/lib/transfer/protocol.mjs'],
 ['/storagePolicy.mjs','src/lib/transfer/storagePolicy.mjs'],
 ['/storage.js','src/lib/transfer/storage.ts'],
 ['/webrtc.js','src/lib/peer/webrtc.ts'],
 ['/opfs-sync-writer-v6.worker.js','public/opfs-sync-writer-v6.worker.js'],
]);
let resolve,reject;
const result=new Promise((res,rej)=>{resolve=res;reject=rej;});
const page=String.raw`<!DOCTYPE html><meta charset="utf-8"><title>PeerLink local transfer smoke</title><pre id="status">Running actual WebRTC and OPFS transfer…</pre><script type="module">
import {Transfer,CHUNK,CHECKSUM_BLOCK,WINDOW_CHUNKS} from './protocol.mjs';
import {diskSink} from './storage.js';
import {WebRtcPeer} from './webrtc.js';
const assert=(value,message)=>{if(!value)throw Error(message);};
let a,b,dc1,dc2,sender,receiver;
const opened=dc=>dc.readyState==='open'?Promise.resolve():new Promise((res,rej)=>{
 dc.addEventListener('open',res,{once:true});dc.addEventListener('error',rej,{once:true});
});
try {
 let failNegotiation,receiveChannel;
 const failure=new Promise((_,reject)=>{failNegotiation=reject;});
 const received=new Promise(resolve=>{receiveChannel=resolve;});
 const failed=()=>failNegotiation(Error('WebRTC negotiation failed'));
 sender=new WebRtcPeer({candidate:c=>void receiver.addCandidate(c).catch(failNegotiation),channel:c=>{dc1=c;},failed});
 receiver=new WebRtcPeer({candidate:c=>void sender.addCandidate(c).catch(failNegotiation),channel:receiveChannel,failed});
 await Promise.race([failure,(async()=>{
   const offer=await sender.offer();assert(offer,'Sender did not produce an offer');
   const answer=await receiver.answer(offer);assert(answer,'Receiver did not produce an answer');
   await sender.acceptAnswer(answer);
   dc2=await received;await Promise.all([opened(dc1),opened(dc2)]);
 })()]);
 dc1.binaryType=dc2.binaryType='arraybuffer';
 const size=2*CHECKSUM_BLOCK+17;
 const bytes=new Uint8Array(size);for(let i=0;i<size;i++)bytes[i]=i%251;
 const source=new Blob([bytes]),file={id:'a'.repeat(32),name:'test.bin',index:0,size};
 const digest=async blob=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer()))).join(',');
 const expected=await digest(source);
 let saved=false,sent=0,ack=0,peak=0,chunkSize=0;
 const sink=await diskSink(file.id,size,async savedFile=>{
   assert(savedFile.size===size,'Wrong saved file length');
   assert(await digest(savedFile)===expected,'Saved file digest mismatch');
   saved=true;
 });
 // Deliberately slow the real writer to exercise the advertised window.
 const write=sink.write.bind(sink);sink.write=async data=>{await new Promise(r=>setTimeout(r,5));await write(data);};
 let resolve,reject;const done=new Promise((res,rej)=>{resolve=res;reject=rej;});
 a=new Transfer(data=>{
   if(typeof data!=='string'){
     sent+=data.byteLength;peak=Math.max(peak,sent-ack);
     assert(sent-ack<=chunkSize*WINDOW_CHUNKS,'Exceeded sender window');
   }
   dc1.send(data);
 },{request:req=>void a.sendFile(file,source,req).catch(reject),sent:resolve,error:reject,chunkSize:bytes=>{chunkSize=bytes;}},undefined,undefined,()=>sender.maxMessageSize);
 b=new Transfer(data=>dc2.send(data),{error:reject});
 dc1.onmessage=e=>{
   if(typeof e.data==='string'){const msg=JSON.parse(e.data);if(msg.type==='ack')ack=msg.offset;}
   a.input(e.data);
 };
 dc2.onmessage=e=>b.input(e.data);
 dc1.onclose=dc2.onclose=()=>reject(Error('Data channel closed during transfer'));
 const start=performance.now();
 await b.receive(file,sink);await done;
 assert(saved && ack===size && sent===size,'Transfer did not finish and verify');
 assert(chunkSize<=CHUNK && peak>chunkSize && peak<=chunkSize*WINDOW_CHUNKS,'Multiple chunks were not observed');
 const elapsed=performance.now()-start;
 // Only the test's own randomly scoped localhost staging file is removed.
 const stage=await (await navigator.storage.getDirectory()).getDirectoryHandle('peerlink-transfers');
 await stage.removeEntry(file.id);
 const status={ok:true,size,peakOutstanding:peak,chunkSize,elapsedMs:Math.round(elapsed),verified:saved};
 document.getElementById('status').textContent=JSON.stringify(status,null,2);
 await fetch('/result',{method:'POST',body:JSON.stringify(status)});
}catch(e){
 const status={ok:false,error:String(e?.stack||e)};
 document.getElementById('status').textContent=JSON.stringify(status,null,2);
 await fetch('/result',{method:'POST',body:JSON.stringify(status)});
}finally{
 a?.close();b?.close();await b?.finishReceive(false).catch(()=>{});sender?.close();receiver?.close();
}
</script>`;
const server=createServer((req,res)=>{
 if(req.url==='/' && req.method==='GET'){res.setHeader('Content-Type','text/html');res.end(page);return;}
 if(req.url==='/result' && req.method==='POST'){
  let body='';req.on('data',chunk=>{body+=chunk;if(body.length>10000)req.destroy();});
  req.on('end',()=>{res.end('ok');try{resolve(JSON.parse(body));}catch(e){reject(e);}});return;
 }
 const file=jsFiles.get(req.url);
 if(req.method==='GET' && file){
  let code=readFileSync(path.join(root,file),'utf8');
  if(file.endsWith('.ts'))code=ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  // Emulate Next's injected public environment with no TURN service configured.
  if(req.url==='/webrtc.js')code='const process = { env: {} };\n'+code;
  res.setHeader('Content-Type','text/javascript');res.end(code);return;
 }
 res.statusCode=404;res.end();
});
let proc,timeout,output='';
try{
 await new Promise((res,rej)=>{server.once('error',rej);server.listen(Number(process.env.PEERLINK_SMOKE_PORT||0),'127.0.0.1',res);});
 const url='http://127.0.0.1:'+server.address().port;
 if(manual){
  console.log('Open this local test URL in a regular browser: '+url);
 }else{
 proc=spawn(chrome,['--headless=new','--disable-gpu','--no-first-run','--disable-background-networking','--disable-extensions','--no-default-browser-check','--user-data-dir='+profile,url],{stdio:['ignore','ignore','pipe']});
 proc.stderr.on('data',data=>{output=(output+data).slice(-3000);});
 proc.on('error',reject);proc.on('exit',(code,signal)=>reject(Error('Chromium exited before the test result: '+(signal||code))));
 }
 timeout=setTimeout(()=>reject(Error('Browser smoke timed out')),manual?120000:45000);
 const status=await result;
 console.log(JSON.stringify(status,null,2));
 if(!status.ok)process.exitCode=1;
}catch(error){
 console.error(String(error));if(output)console.error(output);process.exitCode=1;
}finally{
 clearTimeout(timeout);
 if(proc && proc.exitCode===null){
  proc.kill();
  await Promise.race([new Promise(r=>proc.once('exit',r)),new Promise(r=>setTimeout(r,2000))]);
 }
 server.close();
 rmSync(profile,{recursive:true,force:true,maxRetries:3,retryDelay:100});
}
